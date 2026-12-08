import { assertNotInTransit, postCostChange } from '../inventory/cost-posting';
import { assertEvidencePhoto, evidenceDownloadUrl, MAX_PHOTOS } from '../inventory/evidence-photo';
import type { ObjectStorage } from '../infra/object-storage.service';
import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';
import { v7 as uuidv7 } from 'uuid';
import type { Principal } from '../common/access';
import { AuditOutboxService, type Tx } from '../common/audit-outbox.service';
import { findSqlState } from '../common/db-errors';
import { AppError } from '../common/errors';
import type { RequestStore } from '../common/request-context';
import { ScopeService } from '../common/scope.service';
import { escapeLike, stockBase, type SaleUnitType } from '../catalog/catalog-rules';
import type { Prisma } from '../generated/prisma/client';
import { type AllocTarget, type AllocationMethod as AllocMethod, COST_PAYERS, allocateCost } from './allocation';
import { addDays, nextCodes, stockWrite, vnDay } from '../common/stock-db';

export const QC_RESULTS = ['PASS', 'PARTIAL', 'FAIL'] as const;
export const DOC_STATUSES = ['DRAFT', 'COMPLETED', 'CANCELLED'] as const;
type QcResult = (typeof QC_RESULTS)[number];

export interface LineInput {
  sku_id: string;
  sku_unit_id?: string | null;
  container_type_id?: string | null;
  containers?: number;
  /** bì mỗi thùng (gam); bỏ trống + có loại thùng ⇒ lấy bì chuẩn của loại thùng */
  container_tare_g?: number;
  gross_g?: number;
  units?: number | null;
  avg_piece_g?: number | null;
  brix_x10?: number[];
  ripeness_stage?: number | null;
  qc_result?: QcResult;
  rejected_g?: number;
  rejected_units?: number;
  reject_reason?: string | null;
  invoice_price_per_kg?: number | null;
  invoice_price_per_unit?: number | null;
  expiry_date?: string | null;
}
export interface CostInput {
  version: number;
  /** id khoản do máy khách sinh (UUID) — gửi lại cùng id không ghi trùng */
  entry_id: string;
  type_code: string;
  amount: number;
  method?: AllocMethod;
  payer?: (typeof COST_PAYERS)[number];
  note?: string | null;
  manual_shares?: { line_id: string; amount: number }[];
}
export interface ManualAllocation {
  entry_id: string;
  shares: { line_id: string; amount: number }[];
}
export interface ReceiptCreate {
  supplier_id: string;
  location_id: string;
  received_at?: string;
  invoice_ref?: string | null;
  note?: string | null;
  lines?: LineInput[];
}
export interface ReceiptUpdate {
  version: number;
  supplier_id?: string;
  location_id?: string;
  received_at?: string;
  invoice_ref?: string | null;
  note?: string | null;
}
export interface ReceiptListQuery {
  status?: (typeof DOC_STATUSES)[number];
  supplier_id?: string;
  location_id?: string;
  created_by?: string;
  from?: string;
  to?: string;
  q?: string;
  limit: number;
  after?: string;
}

const MAX_LINES = 500;
const PRICE_FIELDS = ['invoice_price_per_kg', 'invoice_price_per_unit'] as const;

type ReceiptRow = Prisma.GoodsReceiptGetPayload<{ include: typeof RECEIPT_INCLUDE }>;
const RECEIPT_INCLUDE = {
  supplier: { select: { id: true, code: true, name: true } },
  location: { select: { id: true, code: true, name: true, storeId: true, warehouseId: true } },
  creator: { select: { id: true, email: true, staff: { select: { fullName: true } } } },
  costs: { orderBy: { id: 'asc' }, include: { type: { select: { name: true } } } },
  lines: {
    orderBy: { lineNo: 'asc' },
    include: {
      sku: { select: { id: true, skuCode: true, name: true, saleUnitType: true } },
      skuUnit: { select: { id: true, name: true } },
      containerType: { select: { id: true, code: true, name: true } },
      batch: { select: { id: true, code: true, status: true } },
    },
  },
} satisfies Prisma.GoodsReceiptInclude;

type Base = 'GRAM' | 'COUNT';
interface LineQty {
  netG: number;
  rejectedG: number;
  units: number | null;
  rejectedUnits: number;
  qcResult: string;
}
/** Đơn vị tồn của kiểu bán (hàng nhận được: không có combo / dịch vụ — chặn ở lineData) */
const baseOf = (t: string): Base => (stockBase(t as SaleUnitType) === 'GRAM' ? 'GRAM' : 'COUNT');
/** chia làm tròn nửa lên (a, d > 0) */
const roundDiv = (a: bigint, d: bigint) => (a * 2n + d) / (2n * d);

/**
 * Lượng nhận được (sau khi loại ra) của một dòng (NC-37):
 * - hàng cân: gam nhận = tịnh − gam loại ra; số quả (nếu đếm) = số quả − số quả loại ra;
 * - hàng đếm: số nhận = số đếm − số loại ra; gam nhận = tịnh × số nhận ÷ số đếm (phần loại ra không tính khối lượng).
 */
export const accepted = (l: LineQty, base: Base) => {
  if (l.qcResult === 'FAIL') return { g: 0, units: 0 };
  const units = (l.units ?? 0) - l.rejectedUnits;
  if (base === 'COUNT') {
    const all = l.units ?? 0;
    return { g: all > 0 ? Number(roundDiv(BigInt(l.netG) * BigInt(units), BigInt(all))) : 0, units };
  }
  return { g: l.netG - l.rejectedG, units };
};

/**
 * Tiền hàng của lô theo chứng từ nhà cung cấp, tính trên phần NHẬN (phần loại ra không trả tiền — NC-37). Tỷ lệ nhận:
 * hàng cân theo gam, hàng đếm theo số đơn vị.
 * - giá theo kg: giá × gam nhận / 1000;
 * - giá theo đơn vị mua (thùng, sọt — §5.3 "đ/thùng"): giá × số thùng × tỷ lệ nhận.
 * Làm tròn nửa lên tới đồng (ADR-004). Không có giá ⇒ NULL (lô chờ giá). Thiếu mẫu số (không cân / không đếm) ⇒ NULL —
 * KHÔNG bao giờ ra 0 lặng lẽ (FR-INV-06); dòng không đạt ⇒ 0 (không trả tiền).
 */
export function invoiceAmount(
  l: LineQty & { containers: number; invoicePricePerKg: bigint | null; invoicePricePerUnit: bigint | null },
  base: Base,
): bigint | null {
  if (l.invoicePricePerKg == null && l.invoicePricePerUnit == null) return null;
  if (l.qcResult === 'FAIL') return 0n;
  const a = accepted(l, base);
  if (l.invoicePricePerKg != null) return a.g > 0 ? roundDiv(l.invoicePricePerKg * BigInt(a.g), 1000n) : null;
  const [num, den] = base === 'COUNT' ? [a.units, l.units ?? 0] : [a.g, l.netG];
  if (den <= 0 || l.containers <= 0) return null;
  return roundDiv((l.invoicePricePerUnit as bigint) * BigInt(l.containers) * BigInt(num), BigInt(den));
}

/**
 * Phiếu nhận hàng nhà cung cấp (CP05 lát 2 — SPEC §5.3, §21.3.2, §21.3.7). Một API cho web quản lý và app nhân viên kho
 * (NC-34). Vòng đời: phiếu tạm (sửa / xóa được, chưa ghi kho) ⇒ hoàn thành (mỗi dòng đạt tạo 1 lô + ghi `PURCHASE_IN`) ⇒
 * hủy (bút toán đảo; chặn khi hàng của phiếu đã xuất tiếp — T29). Giá nhập: ghi cần `purchase_price:write`, xem cần
 * `purchase_price:read`; dòng không có giá ⇒ lô "chờ giá". Thứ tự khóa: phiếu (FOR UPDATE) → lô (FOR UPDATE khi hủy)
 * → số dư (vị trí, lô tăng dần — qua trigger sổ kho) → bộ đếm mã.
 */
@Injectable()
export class ReceiptsService {
  constructor(
    @Inject(TransactionHost) private readonly txHost: Tx,
    private readonly ao: AuditOutboxService,
    private readonly scope: ScopeService,
    private readonly cls: ClsService<RequestStore>,
  ) {}

  private get tx() {
    return this.txHost.tx;
  }
  private principal(): Principal {
    const p = this.cls.get('principal');
    if (!p) throw new AppError('AUTHENTICATION_REQUIRED', 'Cần đăng nhập');
    return p;
  }
  private can(code: string): boolean {
    return this.principal().permissions.has(code);
  }

  // ───────────────────────────── đọc ─────────────────────────────

  async list(q: ReceiptListQuery) {
    const locs = await this.locationFilter('receipt:read');
    const where: Prisma.GoodsReceiptWhereInput = {
      ...(locs === 'ALL' ? {} : { locationId: { in: locs } }),
      ...(q.status ? { status: q.status } : {}),
      ...(q.supplier_id ? { supplierId: q.supplier_id } : {}),
      ...(q.location_id ? { locationId: locs === 'ALL' || locs.includes(q.location_id) ? q.location_id : '' } : {}),
      ...(q.created_by ? { createdBy: q.created_by } : {}),
      ...(q.from || q.to
        ? { receivedAt: { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lt: new Date(q.to) } : {}) } }
        : {}),
      ...(q.q
        ? { OR: [{ code: { contains: escapeLike(q.q.toUpperCase()) } }, { invoiceRef: { contains: escapeLike(q.q) } }] }
        : {}),
      ...(q.after ? { id: { lt: q.after } } : {}),
    };
    if (q.location_id && locs !== 'ALL' && !locs.includes(q.location_id)) return { items: [], next_after: null };
    const rows = await this.tx.goodsReceipt.findMany({
      where,
      orderBy: { id: 'desc' }, // UUID v7 ⇒ theo thời điểm tạo
      take: q.limit + 1,
      include: {
        supplier: { select: { id: true, code: true, name: true } },
        location: { select: { id: true, code: true, name: true } },
        creator: { select: { id: true, email: true, staff: { select: { fullName: true } } } },
        _count: { select: { lines: true } },
      },
    });
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((r) => ({
        id: r.id,
        code: r.code,
        status: r.status,
        supplier: r.supplier,
        location: r.location,
        received_at: r.receivedAt,
        invoice_ref: r.invoiceRef,
        line_count: r._count.lines,
        created_by: { id: r.creator.id, name: r.creator.staff?.fullName ?? r.creator.email },
        created_at: r.createdAt,
        completed_at: r.completedAt,
        cancelled_at: r.cancelledAt,
      })),
      next_after: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(id: string) {
    const r = await this.tx.goodsReceipt.findUnique({ where: { id }, include: RECEIPT_INCLUDE });
    if (!r || !(await this.scope.hasLocation('receipt:read', r.location))) throw notFound();
    return { ...this.wire(r), photos: await this.photos(r) };
  }

  // ───────────────────────────── ảnh nhận hàng (NC-43 — CP06 lát 8b) ─────────────────────────────

  /**
   * Gắn ảnh thùng hàng / chứng từ giao chụp trên máy tính bảng khi nhận (phiếu tạm): người lập phiếu nhận ở vị trí, ảnh của
   * chính mình, chụp trực tiếp (kiểm như ảnh bằng chứng kho — ADR-014); gắn cho cả phiếu hoặc một dòng; tối đa 20 ảnh.
   */
  async attachPhoto(id: string, version: number, fileId: string, lineId: string | undefined, role: 'GOODS' | 'DOCUMENT') {
    const p = this.principal();
    const r = await this.lockDraft(id, version);
    if (lineId !== undefined && !r.lines.some((l) => l.id === lineId))
      throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng');
    await assertEvidencePhoto(this.tx, p.userId, fileId, RECEIPT_PHOTO_KINDS, 'ảnh nhận hàng');
    if ((await this.photoLinks(r)).length >= MAX_PHOTOS)
      throw invalid(`Một phiếu tối đa ${MAX_PHOTOS} ảnh`, { field: 'file_id' });
    await this.tx.fileLink.create({
      data: {
        ownerType: lineId ? 'goods_receipt_line' : 'goods_receipt',
        ownerId: lineId ?? id,
        fileId,
        role,
      },
    });
    await this.bump(id);
    const out = await this.load(id);
    await this.ao.recordAudit({
      action: 'goods_receipt.photo_add',
      resourceType: 'goods_receipt',
      resourceId: id,
      after: { file: fileId, line: lineId ?? null, role },
    });
    return { ...this.wire(out), photos: await this.photos(out) };
  }

  /**
   * Gỡ ảnh gắn nhầm (phiếu tạm): chỉ ảnh do chính mình chụp; ghi nhật ký. Ảnh vừa gỡ gắn lại được (đúng phiếu / đúng vai
   * trò) nếu còn trong 48 giờ kể từ lúc chụp — như ảnh lệch điều chuyển.
   */
  async detachPhoto(id: string, version: number, fileId: string) {
    const p = this.principal();
    const r = await this.lockDraft(id, version);
    const d = await this.tx.fileLink.deleteMany({
      where: {
        fileId,
        file: { createdBy: p.userId },
        OR: [
          { ownerType: 'goods_receipt', ownerId: id },
          { ownerType: 'goods_receipt_line', ownerId: { in: r.lines.map((l) => l.id) } },
        ],
      },
    });
    if (!d.count) throw new AppError('RESOURCE_NOT_FOUND', 'Ảnh không gắn với phiếu này (hoặc không do bạn chụp)');
    await this.bump(id);
    const out = await this.load(id);
    await this.ao.recordAudit({
      action: 'goods_receipt.photo_remove',
      resourceType: 'goods_receipt',
      resourceId: id,
      before: { file: fileId },
    });
    return { ...this.wire(out), photos: await this.photos(out) };
  }

  /**
   * Đường dẫn tải ảnh theo phiếu: người xem được phiếu nhận ở vị trí (receipt:read); ảnh không gắn phiếu này, hoặc ảnh
   * chứng từ giao (có in giá nhập) mà người xem không có quyền xem giá nhập và không phải người chụp ⇒ 404
   */
  async photoUrl(id: string, fileId: string, storage: ObjectStorage) {
    const r = await this.tx.goodsReceipt.findUnique({ where: { id }, include: RECEIPT_INCLUDE });
    if (!r || !(await this.scope.hasLocation('receipt:read', r.location))) throw notFound();
    if (!(await this.photos(r)).some((x) => x.file_id === fileId))
      throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy ảnh trên chứng từ');
    return evidenceDownloadUrl(this.tx, storage, fileId, [
      { ownerType: 'goods_receipt', ownerIds: [r.id] },
      { ownerType: 'goods_receipt_line', ownerIds: r.lines.map((l) => l.id) },
    ]);
  }

  /** mọi ảnh gắn phiếu / dòng (kể cả ảnh người xem không được thấy) — để đếm giới hạn, ghi nhật ký khi xóa */
  private photoLinks(r: { id: string; lines: { id: string }[] }) {
    return this.tx.fileLink.findMany({
      where: {
        OR: [
          { ownerType: 'goods_receipt', ownerId: r.id },
          { ownerType: 'goods_receipt_line', ownerId: { in: r.lines.map((l) => l.id) } },
        ],
      },
      select: {
        fileId: true,
        ownerType: true,
        ownerId: true,
        role: true,
        file: { select: { capturedAt: true, createdBy: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * ảnh người xem được thấy: ảnh chứng từ giao (DOCUMENT — hóa đơn / phiếu giao của nhà cung cấp thường in đơn giá) chỉ
   * hiện cho người có quyền xem giá nhập hoặc chính người chụp (giữ ẩn giá theo cột — ADR-011)
   */
  private async photos(r: { id: string; lines: { id: string }[] }) {
    const me = this.principal().userId;
    const seePrice = this.can('purchase_price:read');
    const links = await this.photoLinks(r);
    return links
      .filter((x) => x.role !== 'DOCUMENT' || seePrice || x.file.createdBy === me)
      .map((x) => ({
      file_id: x.fileId,
      line_id: x.ownerType === 'goods_receipt_line' ? x.ownerId : null,
      role: x.role,
      captured_at: x.file.capturedAt,
    }));
  }

  // ───────────────────────────── phiếu tạm ─────────────────────────────

  async create(b: ReceiptCreate) {
    const p = this.principal();
    await this.assertSupplier(b.supplier_id);
    await this.assertLocation(b.location_id);
    if ((b.lines?.length ?? 0) > MAX_LINES) throw invalid(`Một phiếu tối đa ${MAX_LINES} dòng`);
    const id = uuidv7();
    const receivedAt = b.received_at ? this.receivedAt(b.received_at) : new Date();
    // kiểm + khóa mặt hàng của mọi dòng TRƯỚC, cấp mã phiếu SAU CÙNG (ERD §6.2: code_sequences cuối)
    const lines: Prisma.GoodsReceiptLineUncheckedUpdateInput[] = [];
    for (const l of b.lines ?? []) {
      if (PRICE_FIELDS.some((k) => l[k] != null)) this.assertPriceWrite();
      lines.push(await this.lineData(l, true, vnDay(receivedAt)));
    }
    const [code] = await nextCodes(this.tx, 'PN', 1);
    await this.tx.goodsReceipt.create({
      data: {
        id,
        code: code as string,
        supplierId: b.supplier_id,
        locationId: b.location_id,
        receivedAt,
        invoiceRef: b.invoice_ref ?? null,
        note: b.note ?? null,
        createdBy: p.userId,
      },
    });
    let lineNo = 0;
    for (const data of lines)
      await this.tx.goodsReceiptLine.create({
        data: { id: uuidv7(), receiptId: id, lineNo: ++lineNo, ...data } as Prisma.GoodsReceiptLineUncheckedCreateInput,
      });
    const r = await this.load(id);
    await this.ao.recordAudit({
      action: 'goods_receipt.create',
      resourceType: 'goods_receipt',
      resourceId: id,
      after: this.auditView(r),
    });
    return this.wire(r);
  }

  async update(id: string, b: ReceiptUpdate) {
    const before = await this.lockDraft(id, b.version);
    if (b.supplier_id && b.supplier_id !== before.supplierId) await this.assertSupplier(b.supplier_id);
    if (b.location_id && b.location_id !== before.locationId) await this.assertLocation(b.location_id);
    await this.tx.goodsReceipt.update({
      where: { id },
      data: {
        supplierId: b.supplier_id,
        locationId: b.location_id,
        receivedAt: b.received_at ? this.receivedAt(b.received_at) : undefined,
        invoiceRef: b.invoice_ref,
        note: b.note,
        version: { increment: 1 },
      },
    });
    return this.afterChange(id, 'goods_receipt.update', before);
  }

  async remove(id: string) {
    const before = await this.lockDraft(id);
    // §21.3.2: chỉ xóa vật lý phiếu tạm do chính mình tạo
    if (before.createdBy !== this.principal().userId)
      throw new AppError('ACTION_FORBIDDEN', 'Chỉ người tạo được xóa phiếu tạm');
    const gone = await this.photoLinks(before);
    await this.tx.fileLink.deleteMany({
      where: {
        OR: [
          { ownerType: 'goods_receipt', ownerId: id },
          { ownerType: 'goods_receipt_line', ownerId: { in: before.lines.map((l) => l.id) } },
        ],
      },
    });
    await this.tx.goodsReceipt.delete({ where: { id } });
    await this.ao.recordAudit({
      action: 'goods_receipt.delete',
      resourceType: 'goods_receipt',
      resourceId: id,
      before: { ...this.auditView(before), photos: gone.map((x) => x.fileId) },
    });
    return { id, deleted: true };
  }

  async addLine(id: string, version: number, l: LineInput) {
    const before = await this.lockDraft(id, version);
    const lineNo = before.lines.reduce((m, x) => Math.max(m, x.lineNo), 0) + 1;
    // số dòng DB giới hạn 1–500 (xóa rồi thêm có thể vượt dù số dòng < 500 — review cổng M5)
    if (before.lines.length >= MAX_LINES || lineNo > MAX_LINES) throw invalid(`Một phiếu tối đa ${MAX_LINES} dòng`);
    if (PRICE_FIELDS.some((k) => l[k] != null)) this.assertPriceWrite();
    const data = await this.lineData(l, true, vnDay(before.receivedAt));
    await this.tx.goodsReceiptLine.create({
      data: { id: uuidv7(), receiptId: id, lineNo, ...data } as Prisma.GoodsReceiptLineUncheckedCreateInput,
    });
    await this.bump(id);
    return this.afterChange(id, 'goods_receipt.line_add', before);
  }

  async updateLine(id: string, lineId: string, version: number, l: Partial<LineInput>) {
    const before = await this.lockDraft(id, version);
    const cur = before.lines.find((x) => x.id === lineId);
    if (!cur) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng hàng');
    if (PRICE_FIELDS.some((k) => l[k] !== undefined)) this.assertPriceWrite();
    // dòng đã có giá: đổi mặt hàng / đơn vị mua làm giá cũ gắn sang hàng khác ⇒ cũng cần quyền ghi giá
    const priced = cur.invoicePricePerKg != null || cur.invoicePricePerUnit != null;
    if (
      priced &&
      ((l.sku_id !== undefined && l.sku_id !== cur.skuId) ||
        (l.sku_unit_id !== undefined && l.sku_unit_id !== cur.skuUnitId))
    )
      this.assertPriceWrite();
    const merged: LineInput = {
      sku_id: l.sku_id ?? cur.skuId,
      sku_unit_id: l.sku_unit_id !== undefined ? l.sku_unit_id : cur.skuUnitId,
      container_type_id: l.container_type_id !== undefined ? l.container_type_id : cur.containerTypeId,
      containers: l.containers ?? cur.containers,
      // đổi loại thùng mà không gửi bì ⇒ lấy bì chuẩn của loại mới
      container_tare_g: l.container_tare_g ?? (l.container_type_id !== undefined ? undefined : cur.containerTareG),
      gross_g: l.gross_g ?? cur.grossG,
      units: l.units !== undefined ? l.units : cur.units,
      avg_piece_g: l.avg_piece_g !== undefined ? l.avg_piece_g : cur.avgPieceG,
      brix_x10: l.brix_x10 ?? cur.brixX10,
      ripeness_stage: l.ripeness_stage !== undefined ? l.ripeness_stage : cur.ripenessStage,
      qc_result: l.qc_result ?? cur.qcResult,
      rejected_g: l.rejected_g ?? cur.rejectedG,
      rejected_units: l.rejected_units ?? cur.rejectedUnits,
      reject_reason: l.reject_reason !== undefined ? l.reject_reason : cur.rejectReason,
      invoice_price_per_kg: l.invoice_price_per_kg !== undefined ? l.invoice_price_per_kg : num(cur.invoicePricePerKg),
      invoice_price_per_unit:
        l.invoice_price_per_unit !== undefined ? l.invoice_price_per_unit : num(cur.invoicePricePerUnit),
      expiry_date: l.expiry_date !== undefined ? l.expiry_date : day(cur.expiryDate),
    };
    // đổi kiểu giá (kg ↔ đơn vị): gửi một trường giá ⇒ trường kia về trống
    if (l.invoice_price_per_kg != null && l.invoice_price_per_unit === undefined) merged.invoice_price_per_unit = null;
    if (l.invoice_price_per_unit != null && l.invoice_price_per_kg === undefined) merged.invoice_price_per_kg = null;
    const data = await this.lineData(
      merged,
      // đổi mặt hàng / loại thùng ⇒ kiểm như dòng mới (không chọn mục đã lưu trữ)
      (l.sku_id !== undefined && l.sku_id !== cur.skuId) ||
        (l.container_type_id != null && l.container_type_id !== cur.containerTypeId),
      vnDay(before.receivedAt),
    );
    await this.tx.goodsReceiptLine.update({ where: { id: lineId }, data });
    await this.bump(id);
    return this.afterChange(id, 'goods_receipt.line_update', before);
  }

  async removeLine(id: string, lineId: string, version: number) {
    const before = await this.lockDraft(id, version);
    if (!before.lines.some((x) => x.id === lineId))
      throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng hàng');
    const gone = await this.tx.fileLink.findMany({
      where: { ownerType: 'goods_receipt_line', ownerId: lineId },
      select: { fileId: true },
    });
    await this.tx.fileLink.deleteMany({ where: { ownerType: 'goods_receipt_line', ownerId: lineId } });
    await this.tx.goodsReceiptLine.delete({ where: { id: lineId } });
    await this.bump(id);
    if (gone.length)
      await this.ao.recordAudit({
        action: 'goods_receipt.photo_remove',
        resourceType: 'goods_receipt',
        resourceId: id,
        before: { files: gone.map((x) => x.fileId), line: lineId },
      });
    return this.afterChange(id, 'goods_receipt.line_remove', before);
  }

  // ───────────────────────────── hoàn thành / hủy ─────────────────────────────

  /**
   * Hoàn thành: mỗi dòng đạt (đạt hết / đạt một phần) tạo 1 lô mã `B{yyMMdd}-{số}` với lượng nhận = tịnh − loại ra, 3 mốc
   * ngày (§21.3.7) và ghi `PURCHASE_IN` vào vị trí nhận. Dòng "không đạt" không tạo lô (trả toàn bộ cho nhà cung cấp).
   */
  async complete(id: string, version: number, manual: ManualAllocation[] = []) {
    const before = await this.lockDraft(id, version);
    if (manual.length) this.assertPriceWrite();
    if (!before.lines.length) throw invalid('Phiếu chưa có dòng hàng');
    const p = this.principal();
    // kiểm lại (phiếu tạm có thể nằm vài ngày): nhà cung cấp, vị trí, mặt hàng chưa lưu trữ — khóa FOR SHARE (chặn lưu trữ
    // song song), mặt hàng theo id tăng dần (ERD §6.2: skus trước)
    const skuIds = [...new Set(before.lines.map((l) => l.skuId))].sort();
    const skus = await this.tx.$queryRaw<
      {
        id: string;
        sale_unit_type: string;
        shelf_life_days: number | null;
        alert_days_before_expiry: number | null;
        stop_app_days_before_expiry: number | null;
        archived: boolean;
      }[]
    >`SELECT id::text, sale_unit_type::text, shelf_life_days, alert_days_before_expiry, stop_app_days_before_expiry,
             archived_at IS NOT NULL AS archived
        FROM core.skus WHERE id = ANY(${skuIds}::uuid[]) ORDER BY id FOR SHARE`;
    const skuById = new Map(skus.map((s) => [s.id, s]));
    await this.assertSupplier(before.supplierId);
    await this.assertLocation(before.locationId);
    const passing = before.lines.filter((l) => l.qcResult !== 'FAIL');
    const today = vnDay();
    for (const l of passing) {
      const s = skuById.get(l.skuId);
      if (!s || s.archived)
        throw invalid(`Dòng ${l.lineNo}: mặt hàng đã lưu trữ — sửa dòng trước khi hoàn thành`, { line_no: l.lineNo });
      const a = accepted(l, baseOf(s.sale_unit_type));
      if (baseOf(s.sale_unit_type) === 'COUNT' ? a.units <= 0 : a.g <= 0)
        throw invalid(`Dòng ${l.lineNo}: không còn lượng nhận sau khi loại ra`, { line_no: l.lineNo });
      const exp = day(l.expiryDate);
      if (exp && exp < today) throw invalid(`Dòng ${l.lineNo}: hạn dùng đã qua`, { line_no: l.lineNo });
    }
    await this.tx.goodsReceipt.update({
      where: { id },
      data: { status: 'COMPLETED', completedBy: p.userId, version: { increment: 1 } },
    });
    const received = vnDay(before.receivedAt);
    const codes = await nextCodes(this.tx, 'B', passing.length);
    const batches = passing.map((l, i) => {
      const s = skuById.get(l.skuId) as NonNullable<ReturnType<typeof skuById.get>>;
      const base = baseOf(s.sale_unit_type);
      const a = accepted(l, base);
      const expiry = day(l.expiryDate) ?? (s.shelf_life_days != null ? addDays(received, s.shelf_life_days) : null);
      const amount = invoiceAmount(l, base);
      const brix = l.brixX10.length ? Math.round(l.brixX10.reduce((x, y) => x + y, 0) / l.brixX10.length) : null;
      return {
        line: l,
        id: uuidv7(),
        code: codes[i] as string,
        expiry,
        amount,
        brix,
        // tồn theo đơn vị chuẩn (§21.3.1): hàng đếm theo số đơn vị; hàng cân theo gam — chỉ "quả theo cân" giữ thêm số quả
        // (như danh mục CP04); lô vẫn lưu đủ khối lượng + số đếm nhận làm thông tin
        qtyG: base === 'COUNT' ? 0 : a.g,
        qtyUnits: base === 'COUNT' || s.sale_unit_type === 'PIECE_BY_WEIGHT' ? a.units : 0,
        batchG: a.g,
        batchUnits: a.units,
        alert: expiry && s.alert_days_before_expiry != null ? addDays(expiry, -s.alert_days_before_expiry) : null,
        stopApp:
          expiry && s.stop_app_days_before_expiry != null ? addDays(expiry, -s.stop_app_days_before_expiry) : null,
      };
    });
    // chi phí nhập ghi lúc phiếu tạm ⇒ phân bổ vào các lô mới (§21.3.5), cộng vào giá vốn nhập
    const entries = await this.tx.landedCostEntry.findMany({
      where: { receiptId: id, allocatedAt: null },
      orderBy: { id: 'asc' },
    });
    for (const m of manual)
      if (!entries.some((x) => x.id === m.entry_id && x.method === 'MANUAL'))
        throw invalid('Khoản chi phí không thuộc phiếu hoặc không phân bổ "chỉ định tay"', { entry_id: m.entry_id });
    const targets: AllocTarget[] = batches.map((b) => ({
      batchId: b.id,
      lineId: b.line.id,
      grams: b.batchG,
      containers: b.line.containers,
      value: b.amount,
    }));
    const allocs: { entryId: string; batchId: string; amount: bigint }[] = [];
    const landed = new Map<string, bigint>();
    for (const x of entries) {
      const share = allocateCost(x.amount, x.method, targets, manual.find((m) => m.entry_id === x.id)?.shares);
      for (const [batchId, amount] of share) {
        allocs.push({ entryId: x.id, batchId, amount });
        landed.set(batchId, (landed.get(batchId) ?? 0n) + amount);
      }
    }
    for (const b of batches) {
      await this.tx.inventoryBatch.create({
        data: {
          id: b.id,
          code: b.code,
          skuId: b.line.skuId,
          supplierId: before.supplierId,
          receiptLineId: b.line.id,
          receivedAt: before.receivedAt,
          expiryDate: b.expiry ? new Date(b.expiry) : null,
          alertDate: b.alert ? new Date(b.alert) : null,
          stopSellAppDate: b.stopApp ? new Date(b.stopApp) : null,
          ripenessStage: b.line.ripenessStage,
          brixAvgX10: b.brix,
          avgPieceG: b.line.avgPieceG,
          qtyInG: BigInt(b.batchG),
          qtyInUnits: b.batchUnits,
          invoiceAmount: b.amount,
          landedExtraAmount: landed.get(b.id) ?? 0n,
          status: b.amount == null ? 'PENDING_COST' : 'ACTIVE',
        },
      });
    }
    if (allocs.length) await this.tx.landedCostAllocation.createMany({ data: allocs });
    if (entries.length)
      await this.tx.landedCostEntry.updateMany({
        where: { id: { in: entries.map((x) => x.id) } },
        data: { allocatedAt: new Date() }, // trigger đặt giờ máy chủ
      });
    // phát sinh theo (vị trí, lô) tăng dần — thứ tự khóa số dư (ERD §6.2); cùng một vị trí ⇒ theo mã lô
    // (today: ngày làm việc đã tính ở trên)
    for (const b of [...batches].sort((x, y) => (x.id < y.id ? -1 : 1))) {
      await stockWrite(() =>
        this.tx.stockMovement.create({
          data: {
            id: uuidv7(),
            businessDate: new Date(today),
            locationId: before.locationId,
            batchId: b.id,
            skuId: b.line.skuId,
            movementType: 'PURCHASE_IN',
            qtyG: BigInt(b.qtyG),
            qtyUnits: b.qtyUnits,
            // giá vốn nhập = tiền hàng + chi phí nhập phân bổ; lô chờ giá ⇒ NULL (nhập giá sau ⇒ COST_ADJUST)
            costAmount: b.amount == null ? null : b.amount + (landed.get(b.id) ?? 0n),
            sourceType: 'goods_receipt',
            sourceId: id,
            sourceLineId: b.line.id,
            createdBy: p.userId,
          },
        }),
      );
    }
    const r = await this.load(id);
    await this.ao.recordAudit({
      action: 'goods_receipt.complete',
      resourceType: 'goods_receipt',
      resourceId: id,
      before: { status: before.status, version: before.version },
      after: { ...this.auditView(r), batches: batches.map((b) => b.code) },
    });
    return this.wire(r);
  }

  /**
   * Hủy phiếu đã hoàn thành (Master — NC-36): ghi bút toán đảo cho mọi `PURCHASE_IN` của phiếu, lô về "hết hàng". Chặn
   * (T29) khi bất kỳ lô nào của phiếu đã có phát sinh khác (bán, chuyển, trả, điều chỉnh giá…) hoặc nằm trên phiếu trả nhà
   * cung cấp. Khóa các lô (FOR UPDATE) TRƯỚC khi kiểm ⇒ phát sinh song song của lô phải chờ (không lọt giữa kiểm và đảo).
   */
  async cancel(id: string, version: number, reason: string) {
    const p = this.principal();
    const before = await this.lockReceipt(id);
    if (before.status !== 'COMPLETED')
      throw new AppError('INVALID_STATE_TRANSITION', 'Chỉ hủy được phiếu đã hoàn thành', { status: before.status });
    if (before.version !== version) throw versionConflict(before.version);
    const batchIds = before.lines.flatMap((l) => (l.batch ? [l.batch.id] : []));
    if (batchIds.length) {
      // Khóa LÔ trước (không khóa số dư): mọi phát sinh của lô (mọi vị trí, cả điều chỉnh giá) và dòng phiếu trả đều lấy
      // KEY SHARE trên lô qua khóa ngoại TRƯỚC khi chạm số dư ⇒ FOR UPDATE trên lô là điểm tuần tự hóa, không vòng chờ.
      await this.tx.$queryRaw`
        SELECT 1 FROM core.inventory_batches WHERE id = ANY(${batchIds}::uuid[]) ORDER BY id FOR UPDATE`;
      const downstream = await this.tx.$queryRaw<{ code: string }[]>`
        SELECT DISTINCT b.code FROM core.inventory_batches b
        WHERE b.id = ANY(${batchIds}::uuid[])
          AND (EXISTS (SELECT 1 FROM core.stock_movements m
                        WHERE m.batch_id = b.id AND NOT (m.source_type = 'goods_receipt' AND m.source_id = ${id}::uuid)
                          AND m.source_type <> 'batch_cost'
                          -- chi phí đến muộn / khoản đảo của chính phiếu này: đảo cùng phiếu (CP06 lát 6)
                          AND NOT (m.source_type = 'landed_cost_entry' AND m.source_id IN
                                   (SELECT e.id FROM core.landed_cost_entries e WHERE e.receipt_id = ${id}::uuid))
                          -- cặp phát sinh đã đảo (phiếu trả / chứng từ khác đã hủy) không còn là "xuất tiếp" (review cổng M1)
                          AND m.reversal_of_id IS NULL
                          AND NOT EXISTS (SELECT 1 FROM core.stock_movements r WHERE r.reversal_of_id = m.id))
               -- phiếu trả đã hủy không chặn (phiếu tạm vẫn chặn — đang định trả lô này)
               OR EXISTS (SELECT 1 FROM core.supplier_return_lines s JOIN core.supplier_returns sr ON sr.id = s.return_id
                           WHERE s.batch_id = b.id AND sr.status <> 'CANCELLED'))
        ORDER BY b.code`;
      if (downstream.length)
        throw new AppError(
          'DOCUMENT_HAS_DOWNSTREAM',
          `Không hủy được: hàng của lô ${downstream.map((d) => d.code).join(', ')} đã được xuất tiếp hoặc điều chỉnh — chỉ được điều chỉnh, không hủy phiếu`,
          { batches: downstream.map((d) => d.code) },
        );
    }
    // đảo: nhập kho của phiếu + điều chỉnh giá vốn do nhập / sửa giá lô (không phải xuất tiếp — review lát 3)
    const originals = await this.tx.stockMovement.findMany({
      where: {
        reversalOfId: null,
        reversedBy: null,
        OR: [
          { sourceType: 'goods_receipt', sourceId: id, movementType: 'PURCHASE_IN' },
          { sourceType: 'batch_cost', batchId: { in: batchIds } },
          { sourceType: 'landed_cost_entry', sourceId: { in: before.costs.map((c) => c.id) } },
        ],
      },
      orderBy: [{ locationId: 'asc' }, { batchId: 'asc' }],
    });
    const today = new Date(vnDay());
    for (const m of originals) {
      await stockWrite(() =>
        this.tx.stockMovement.create({
          data: {
            id: uuidv7(),
            businessDate: today,
            locationId: m.locationId,
            batchId: m.batchId,
            skuId: m.skuId,
            movementType: m.movementType,
            qtyG: -m.qtyG,
            qtyUnits: -m.qtyUnits,
            costAmount: m.costAmount == null ? null : -m.costAmount,
            sourceType: m.sourceType,
            sourceId: m.sourceId,
            sourceLineId: m.sourceLineId,
            reversalOfId: m.id,
            reasonCode: 'RECEIPT_CANCELLED',
            createdBy: p.userId,
          },
        }),
      );
    }
    if (batchIds.length)
      await this.tx.inventoryBatch.updateMany({
        where: { id: { in: batchIds } },
        data: { status: 'DEPLETED', version: { increment: 1 } },
      });
    await this.tx.goodsReceipt.update({
      where: { id },
      data: { status: 'CANCELLED', cancelledBy: p.userId, cancelReason: reason, version: { increment: 1 } },
    });
    const r = await this.load(id);
    await this.ao.recordAudit({
      action: 'goods_receipt.cancel',
      resourceType: 'goods_receipt',
      resourceId: id,
      reason,
      before: { status: before.status, version: before.version },
      after: { ...this.auditView(r), reversed_movements: originals.length },
    });
    return this.wire(r);
  }

  // ───────────────────────────── chi phí nhập (§5.4, §21.3.5) ─────────────────────────────

  /**
   * Thêm khoản chi phí nhập. Phiếu tạm: chỉ ghi khoản, phân bổ khi hoàn thành. Phiếu đã hoàn thành (chi phí đến muộn —
   * hóa đơn xe về sau): phân bổ ngay vào các lô của phiếu, cộng chi phí lô và ghi `COST_ADJUST` (nguồn
   * `landed_cost_entry`) cho lô đã có giá — phần lô đã bán vào giá vốn ngày ghi nhận (báo cáo CP10). Lô chờ giá chỉ cộng
   * chi phí lô; khi nhập giá sẽ ghi một lần cả tiền hàng + chi phí. Khóa: phiếu → các lô (id tăng dần).
   */
  async addCost(id: string, b: CostInput) {
    const p = this.principal();
    const before = await this.lockReceipt(id, 'purchase_price:write');
    // chống ghi trùng (bấm hai lần / gửi lại khi mất mạng): id khoản do máy khách sinh — đã có thì trả kết quả cũ
    const dup = await this.tx.landedCostEntry.findUnique({ where: { id: b.entry_id } });
    if (dup) {
      if (
        dup.receiptId !== id ||
        dup.typeCode !== b.type_code ||
        dup.amount !== BigInt(b.amount) ||
        (b.method !== undefined && dup.method !== b.method) ||
        (b.payer !== undefined && dup.payer !== b.payer)
      )
        throw new AppError('IDEMPOTENCY_CONFLICT', 'Mã khoản chi phí đã dùng cho nội dung khác');
      await this.ao.recordAudit({
        action: 'goods_receipt.cost_add_replay',
        resourceType: 'goods_receipt',
        resourceId: id,
        after: { entry_id: dup.id },
      });
      return this.wire(before);
    }
    if (before.version !== b.version) throw versionConflict(before.version);
    if (before.status === 'CANCELLED')
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu đã hủy không thêm chi phí được', { status: before.status });
    const type = await this.tx.landedCostType.findUnique({ where: { code: b.type_code } });
    if (!type || type.archivedAt) throw invalid('Không tìm thấy loại chi phí nhập', { field: 'type_code' });
    const method = b.method ?? type.defaultMethod;
    if (b.manual_shares?.length && method !== 'MANUAL')
      throw invalid('Số tiền theo dòng chỉ dùng với cách phân bổ "chỉ định tay"', { field: 'manual_shares' });
    if (before.status === 'DRAFT' && b.manual_shares?.length)
      throw invalid('Phiếu tạm: số tiền chỉ định tay ghi khi hoàn thành phiếu', { field: 'manual_shares' });
    if (
      before.status === 'DRAFT' &&
      method === 'VALUE' &&
      before.lines.some((l) => l.qcResult !== 'FAIL' && l.invoicePricePerKg == null && l.invoicePricePerUnit == null)
    )
      throw invalid('Có dòng chưa có giá nhập — không phân bổ theo giá trị được; chọn cách khác hoặc nhập giá trước', {
        field: 'method',
      });
    const entryId = b.entry_id;
    try {
      await this.tx.landedCostEntry.create({
        data: {
          id: entryId,
          receiptId: id,
          typeCode: type.code,
          amount: BigInt(b.amount),
          method,
          payer: b.payer ?? type.defaultPayer,
          note: b.note ?? null,
          createdBy: p.userId,
        },
      });
    } catch (e) {
      // cùng id khoản gửi song song cho HAI phiếu khác nhau (khóa phiếu khác nhau) ⇒ trùng khóa chính
      if ((e as { code?: string }).code === 'P2002' || findSqlState(e) === '23505')
        throw new AppError('IDEMPOTENCY_CONFLICT', 'Mã khoản chi phí đã dùng cho nội dung khác');
      throw e;
    }
    let late: { code: string; amount: string }[] = [];
    if (before.status === 'COMPLETED') {
      const batchLines = before.lines.filter((l) => l.batch);
      const batchIds = batchLines.map((l) => (l.batch as { id: string }).id).sort();
      const locked = await this.tx.$queryRaw<
        { id: string; code: string; qty_in_g: bigint; invoice_amount: bigint | null }[]
      >`SELECT id::text, code, qty_in_g, invoice_amount FROM core.inventory_batches
         WHERE id = ANY(${batchIds}::uuid[]) ORDER BY id FOR UPDATE`;
      const byId = new Map(locked.map((x) => [x.id, x]));
      await assertNotInTransit(
        this.tx,
        locked.filter((x) => x.invoice_amount != null).map((x) => x.id),
        'ghi chi phí đến muộn',
      );
      const targets: AllocTarget[] = batchLines.map((l) => {
        const bt = byId.get((l.batch as { id: string }).id);
        return {
          batchId: (l.batch as { id: string }).id,
          lineId: l.id,
          grams: Number(bt?.qty_in_g ?? 0),
          containers: l.containers,
          value: bt?.invoice_amount ?? null,
        };
      });
      const share = allocateCost(BigInt(b.amount), method, targets, b.manual_shares);
      const rows = [...share].filter(([, a]) => a > 0n);
      await this.tx.landedCostAllocation.createMany({
        data: [...share].map(([batchId, amount]) => ({ entryId, batchId, amount })),
      });
      for (const [batchId, amount] of rows)
        await this.tx.inventoryBatch.update({
          where: { id: batchId },
          data: { landedExtraAmount: { increment: amount }, version: { increment: 1 } },
        });
      await this.tx.landedCostEntry.update({ where: { id: entryId }, data: { allocatedAt: new Date() } });
      for (const [batchId, amount] of rows.sort(([x], [y]) => (x < y ? -1 : 1))) {
        if (byId.get(batchId)?.invoice_amount == null) continue; // lô chờ giá: ghi khi nhập giá
        // phần còn tồn vào từng vị trí đang giữ lô; phần đã bán / xuất vào giá vốn ngày ghi nhận (CP05 §8)
        await postCostChange(this.tx, {
          batchId,
          delta: amount,
          expenseLocationId: before.locationId,
          sourceType: 'landed_cost_entry',
          sourceId: entryId,
          sourceLineId: batchLines.find((l) => l.batch?.id === batchId)?.id ?? null,
          adjustReason: 'LATE_LANDED_COST',
          expenseReason: 'LATE_LANDED_COST_SOLD',
          createdBy: p.userId,
        });
      }
      late = rows.map(([batchId, amount]) => ({ code: byId.get(batchId)?.code ?? batchId, amount: amount.toString() }));
    }
    // phiếu đã hoàn thành không đổi (document_guard) — chỉ phiếu tạm tăng phiên bản
    if (before.status === 'DRAFT') await this.bump(id);
    const r = await this.load(id);
    await this.ao.recordAudit({
      action: before.status === 'DRAFT' ? 'goods_receipt.cost_add' : 'goods_receipt.cost_add_late',
      resourceType: 'goods_receipt',
      resourceId: id,
      after: { entry_id: entryId, type_code: type.code, amount: b.amount, method, allocations: late },
    });
    return this.wire(r);
  }

  /**
   * Đảo một khoản chi phí đã phân bổ (ghi sai — CP05 §8): khoản đảo số tiền âm, phân bổ đúng −phần gốc của từng lô, trừ chi
   * phí lô; giá trị sổ kho tách như sửa giá (phần còn tồn chỉnh vào vị trí, phần đã bán / xuất vào giá vốn ngày ghi nhận).
   * Chỉ Master; lô đã có bán / xuất ⇒ cần xác thực lại (như sửa giá lô đã bán). Khóa: phiếu → các lô (id tăng dần).
   */
  async reverseCost(id: string, entryId: string, reason: string) {
    const p = this.principal();
    const before = await this.lockReceipt(id, 'purchase_price:write');
    if (before.status !== 'COMPLETED')
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        'Chỉ đảo chi phí của phiếu đã hoàn thành (phiếu tạm thì xóa khoản)',
        {
          status: before.status,
        },
      );
    const orig = await this.tx.landedCostEntry.findFirst({
      where: { id: entryId, receiptId: id },
      include: { allocations: true, reversedBy: { select: { id: true } } },
    });
    if (!orig) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy khoản chi phí');
    if (orig.reversalOfId) throw new AppError('INVALID_STATE_TRANSITION', 'Không đảo một khoản đảo');
    if (orig.reversedBy) throw new AppError('INVALID_STATE_TRANSITION', 'Khoản chi phí đã được đảo');
    if (!orig.allocatedAt) throw new AppError('INVALID_STATE_TRANSITION', 'Khoản chưa phân bổ — không cần đảo');
    const batchIds = [...new Set(orig.allocations.map((a) => a.batchId))].sort();
    const locked = await this.tx.$queryRaw<{ id: string; invoice_amount: bigint | null }[]>`
      SELECT id::text, invoice_amount FROM core.inventory_batches WHERE id = ANY(${batchIds}::uuid[]) ORDER BY id FOR UPDATE`;
    const priced = locked.filter((x) => x.invoice_amount != null).map((x) => x.id);
    await assertNotInTransit(this.tx, priced, 'đảo chi phí');
    // chi phí đã hoàn khi trả nhà cung cấp không được vượt chi phí nhập còn lại của lô sau khi đảo (kiểm như lúc trả)
    const refunded = await this.tx.supplierReturnLine.groupBy({
      by: ['batchId'],
      where: { batchId: { in: batchIds }, supplierReturn: { status: 'COMPLETED' } },
      _sum: { refundLandedAmount: true },
    });
    const extra = new Map(
      (
        await this.tx.inventoryBatch.findMany({
          where: { id: { in: batchIds } },
          select: { id: true, code: true, landedExtraAmount: true },
        })
      ).map((x) => [x.id, x]),
    );
    for (const a of orig.allocations) {
      const got = refunded.find((x) => x.batchId === a.batchId)?._sum.refundLandedAmount ?? 0n;
      const b = extra.get(a.batchId);
      if (b && got > b.landedExtraAmount - a.amount)
        throw new AppError(
          'INVALID_STATE_TRANSITION',
          `Lô ${b.code} đã được nhà cung cấp hoàn chi phí nhập nhiều hơn phần còn lại sau khi đảo — xử lý phiếu trả trước`,
          { batch: b.code },
        );
    }
    const sold =
      priced.length > 0 &&
      (await this.tx.stockMovement.count({
        where: {
          batchId: { in: priced },
          NOT: { movementType: { in: ['PURCHASE_IN', 'COST_ADJUST', 'COST_EXPENSE'] } },
        },
      })) > 0;
    if (sold && !(p.stepUpUntil && p.stepUpUntil.getTime() > Date.now()))
      throw new AppError('STEP_UP_REQUIRED', 'Lô đã có bán / xuất — cần xác thực lại trước khi đảo chi phí');
    const revId = uuidv7();
    await this.tx.landedCostEntry.create({
      data: {
        id: revId,
        receiptId: id,
        typeCode: orig.typeCode,
        amount: -orig.amount,
        method: orig.method,
        payer: orig.payer,
        note: reason,
        reversalOfId: orig.id,
        createdBy: p.userId,
      },
    });
    await this.tx.landedCostAllocation.createMany({
      data: orig.allocations.map((a) => ({ entryId: revId, batchId: a.batchId, amount: -a.amount })),
    });
    for (const a of [...orig.allocations].sort((x, y) => (x.batchId < y.batchId ? -1 : 1)))
      if (a.amount !== 0n)
        await this.tx.inventoryBatch.update({
          where: { id: a.batchId },
          data: { landedExtraAmount: { decrement: a.amount }, version: { increment: 1 } },
        });
    await this.tx.landedCostEntry.update({ where: { id: revId }, data: { allocatedAt: new Date() } });
    const lineOf = (batchId: string) => before.lines.find((l) => l.batch?.id === batchId)?.id ?? null;
    const split: { batch: string; on_stock: string; to_cost_of_sold: string }[] = [];
    for (const a of [...orig.allocations].sort((x, y) => (x.batchId < y.batchId ? -1 : 1))) {
      if (a.amount === 0n || !priced.includes(a.batchId)) continue;
      const r = await postCostChange(this.tx, {
        batchId: a.batchId,
        delta: -a.amount,
        expenseLocationId: before.locationId,
        sourceType: 'landed_cost_entry',
        sourceId: revId,
        sourceLineId: lineOf(a.batchId),
        adjustReason: 'LANDED_COST_REVERSED',
        expenseReason: 'LANDED_COST_REVERSED_SOLD',
        createdBy: p.userId,
      });
      split.push({ batch: a.batchId, on_stock: r.adjusted.toString(), to_cost_of_sold: r.expensed.toString() });
    }
    const r = await this.load(id);
    await this.ao.recordAudit({
      action: 'goods_receipt.cost_reverse',
      resourceType: 'goods_receipt',
      resourceId: id,
      reason,
      before: { entry_id: orig.id, type_code: orig.typeCode, amount: orig.amount.toString() },
      after: { reversal_id: revId, sold_before_change: sold, split },
    });
    return this.wire(r);
  }

  async removeCost(id: string, entryId: string, version: number) {
    const before = await this.lockReceipt(id, 'purchase_price:write');
    if (before.status !== 'DRAFT')
      throw new AppError('INVALID_STATE_TRANSITION', 'Chỉ xóa chi phí của phiếu tạm', { status: before.status });
    if (before.version !== version) throw versionConflict(before.version);
    const x = before.costs.find((c) => c.id === entryId);
    if (!x) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy khoản chi phí');
    await this.tx.landedCostEntry.delete({ where: { id: entryId } });
    await this.bump(id);
    const r = await this.load(id);
    await this.ao.recordAudit({
      action: 'goods_receipt.cost_remove',
      resourceType: 'goods_receipt',
      resourceId: id,
      before: { entry_id: entryId, type_code: x.typeCode, amount: x.amount.toString() },
    });
    return this.wire(r);
  }

  // ───────────────────────────── nội bộ ─────────────────────────────

  private async lockReceipt(id: string, permission = 'receipt:create') {
    const locked = await this.tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM core.goods_receipts WHERE id = ${id}::uuid FOR UPDATE`;
    if (!locked.length) throw notFound();
    const r = await this.load(id);
    if (!(await this.scope.hasLocation(permission, r.location))) throw notFound();
    return r;
  }

  private async lockDraft(id: string, version?: number) {
    const r = await this.lockReceipt(id);
    if (r.status !== 'DRAFT')
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu không còn là phiếu tạm — không sửa được', {
        status: r.status,
      });
    if (version !== undefined && r.version !== version) throw versionConflict(r.version);
    return r;
  }

  private bump(id: string) {
    return this.tx.goodsReceipt.update({ where: { id }, data: { version: { increment: 1 } } });
  }

  private load(id: string): Promise<ReceiptRow> {
    return this.tx.goodsReceipt.findUniqueOrThrow({ where: { id }, include: RECEIPT_INCLUDE });
  }

  private async afterChange(id: string, action: string, before: ReceiptRow) {
    const r = await this.load(id);
    await this.ao.recordAudit({
      action,
      resourceType: 'goods_receipt',
      resourceId: id,
      before: this.auditView(before),
      after: this.auditView(r),
    });
    return this.wire(r);
  }

  private assertPriceWrite() {
    if (!this.can('purchase_price:write'))
      throw new AppError('ACTION_FORBIDDEN', 'Bạn không có quyền nhập giá nhập — để trống, Master sẽ nhập sau', {
        permission: 'purchase_price:write',
      });
  }

  private async assertSupplier(id: string) {
    const s = await this.tx.$queryRaw<{ archived: boolean }[]>`
      SELECT archived_at IS NOT NULL AS archived FROM core.suppliers WHERE id = ${id}::uuid FOR SHARE`;
    if (!s.length) throw invalid('Không tìm thấy nhà cung cấp', { field: 'supplier_id' });
    if (s[0]?.archived) throw invalid('Nhà cung cấp đã lưu trữ', { field: 'supplier_id' });
  }

  private async assertLocation(id: string) {
    const l = await this.tx.location.findUnique({
      where: { id },
      select: { type: true, archivedAt: true, storeId: true, warehouseId: true },
    });
    if (!l || !(await this.scope.hasLocation('receipt:create', l)))
      throw invalid('Không tìm thấy vị trí nhận hoặc vị trí ngoài phạm vi của bạn', { field: 'location_id' });
    if (l.archivedAt) throw invalid('Vị trí nhận đã lưu trữ', { field: 'location_id' });
    if (l.type === 'IN_TRANSIT')
      throw invalid('Không nhận hàng vào vị trí "đang vận chuyển"', { field: 'location_id' });
  }

  /** thời điểm nhận: không ở tương lai (lệch đồng hồ tối đa 5 phút), không quá 31 ngày trước */
  private receivedAt(v: string): Date {
    const d = new Date(v);
    const now = Date.now();
    if (d.getTime() > now + 5 * 60_000)
      throw invalid('Thời điểm nhận không được ở tương lai', { field: 'received_at' });
    if (d.getTime() < now - 31 * 86_400_000)
      throw invalid('Thời điểm nhận quá 31 ngày trước', { field: 'received_at' });
    return d;
  }

  /** Kiểm + tính dòng: tịnh = cả bì − số thùng × bì (§5.3); trả dữ liệu ghi (khóa SKU FOR SHARE — chặn lưu trữ song song). */
  private async lineData(
    l: LineInput,
    isNew: boolean,
    receivedDay?: string,
  ): Promise<Prisma.GoodsReceiptLineUncheckedUpdateInput> {
    const sku = await this.tx.$queryRaw<{ sale_unit_type: SaleUnitType; archived: boolean }[]>`
      SELECT sale_unit_type, archived_at IS NOT NULL AS archived FROM core.skus WHERE id = ${l.sku_id}::uuid FOR SHARE`;
    const s = sku[0];
    if (!s) throw invalid('Không tìm thấy mặt hàng', { field: 'sku_id' });
    if (s.archived && isNew) throw invalid('Mặt hàng đã lưu trữ', { field: 'sku_id' });
    const base = stockBase(s.sale_unit_type);
    // combo lắp từ hàng có sẵn (CP08), dịch vụ không tồn kho ⇒ không nhận từ nhà cung cấp
    if (base === 'NONE' || s.sale_unit_type === 'BUNDLE')
      throw invalid('Combo và dịch vụ không nhận hàng từ nhà cung cấp', { field: 'sku_id' });
    if (l.sku_unit_id) {
      const u = await this.tx.skuUnit.findFirst({ where: { id: l.sku_unit_id, skuId: l.sku_id } });
      if (!u) throw invalid('Đơn vị mua không thuộc mặt hàng', { field: 'sku_unit_id' });
    }
    let tare = l.container_tare_g;
    if (l.container_type_id) {
      const c = await this.tx.containerType.findUnique({ where: { id: l.container_type_id } });
      if (!c || (c.archivedAt && isNew)) throw invalid('Không tìm thấy loại thùng', { field: 'container_type_id' });
      tare ??= c.tareG;
    }
    tare ??= 0;
    const containers = l.containers ?? 0;
    const gross = l.gross_g ?? 0;
    const net = gross - containers * tare;
    if (net < 0) throw invalid('Khối lượng tịnh âm: cả bì nhỏ hơn số thùng × bì', { field: 'gross_g' });
    if (base === 'GRAM' && net <= 0) throw invalid('Hàng bán cân phải cân khối lượng cả bì', { field: 'gross_g' });
    if (base === 'COUNT' && !(l.units && l.units > 0))
      throw invalid('Hàng đếm phải nhập số lượng đếm được', { field: 'units' });
    const qc = l.qc_result ?? 'PASS';
    const rejG = qc === 'PASS' ? 0 : (l.rejected_g ?? 0);
    const rejU = qc === 'PASS' ? 0 : (l.rejected_units ?? 0);
    if (rejG > net) throw invalid('Khối lượng loại ra lớn hơn khối lượng tịnh', { field: 'rejected_g' });
    if (rejU > (l.units ?? 0)) throw invalid('Số lượng loại ra lớn hơn số đếm được', { field: 'rejected_units' });
    if (qc === 'PARTIAL' && rejG === 0 && rejU === 0)
      throw invalid('"Đạt một phần" phải ghi lượng loại ra', { field: 'rejected_g' });
    // hàng đếm: phần nhận tính theo số đơn vị ⇒ đạt một phần phải ghi số loại ra
    if (qc === 'PARTIAL' && base === 'COUNT' && rejU === 0)
      throw invalid('Hàng đếm "đạt một phần" phải ghi số lượng loại ra', { field: 'rejected_units' });
    if (l.invoice_price_per_kg != null && l.invoice_price_per_unit != null)
      throw invalid('Chỉ ghi một kiểu giá: theo kg hoặc theo đơn vị mua', { field: 'invoice_price_per_unit' });
    if (l.invoice_price_per_unit != null && !(l.sku_unit_id && containers > 0))
      throw invalid('Giá theo đơn vị mua cần chọn đơn vị mua và nhập số thùng', { field: 'invoice_price_per_unit' });
    if (l.invoice_price_per_kg != null && base === 'COUNT' && net <= 0)
      throw invalid('Giá theo kg cần cân khối lượng cả bì', { field: 'gross_g' });
    if (l.expiry_date) {
      if (l.expiry_date < (receivedDay ?? vnDay()) || l.expiry_date < vnDay())
        throw invalid('Hạn dùng đã qua hoặc trước ngày nhận', { field: 'expiry_date' });
      if (l.expiry_date > addDays(vnDay(), 730)) throw invalid('Hạn dùng quá 2 năm', { field: 'expiry_date' });
    }
    return {
      skuId: l.sku_id,
      skuUnitId: l.sku_unit_id ?? null,
      containerTypeId: l.container_type_id ?? null,
      containers,
      containerTareG: tare,
      grossG: gross,
      netG: net,
      units: l.units ?? null,
      avgPieceG: l.avg_piece_g ?? null,
      brixX10: l.brix_x10 ?? [],
      ripenessStage: l.ripeness_stage ?? null,
      qcResult: qc,
      rejectedG: qc === 'FAIL' ? net : rejG,
      rejectedUnits: qc === 'FAIL' ? (l.units ?? 0) : rejU,
      rejectReason: l.reject_reason ?? null,
      invoicePricePerKg: l.invoice_price_per_kg == null ? null : BigInt(l.invoice_price_per_kg),
      invoicePricePerUnit: l.invoice_price_per_unit == null ? null : BigInt(l.invoice_price_per_unit),
      expiryDate: l.expiry_date ? new Date(l.expiry_date) : null,
    };
  }

  /** Vị trí người gọi được xem: 'ALL' hoặc danh sách id */
  async locationFilter(permission: string): Promise<'ALL' | string[]> {
    const [stores, whs] = await Promise.all([this.scope.stores(permission), this.scope.warehouses(permission)]);
    if (stores === 'ALL' && whs === 'ALL') return 'ALL';
    const or: Prisma.LocationWhereInput[] = [];
    if (stores === 'ALL') or.push({ storeId: { not: null } });
    else if (stores.size) or.push({ storeId: { in: [...stores] } });
    if (whs === 'ALL') or.push({ warehouseId: { not: null } });
    else if (whs.size) or.push({ warehouseId: { in: [...whs] } });
    if (!or.length) return [];
    return (await this.tx.location.findMany({ where: { OR: or }, select: { id: true } })).map((x) => x.id);
  }

  /** Bản ghi audit: không chứa giá nhập (người xem nhật ký chưa chắc có quyền xem giá) — chỉ ghi dòng nào có giá */
  private auditView(r: ReceiptRow) {
    return {
      code: r.code,
      status: r.status,
      version: r.version,
      supplier_id: r.supplierId,
      location_id: r.locationId,
      received_at: r.receivedAt,
      lines: r.lines.map((l) => ({
        line_no: l.lineNo,
        sku_id: l.skuId,
        net_g: l.netG,
        units: l.units,
        qc_result: l.qcResult,
        rejected_g: l.rejectedG,
        has_price: l.invoicePricePerKg != null || l.invoicePricePerUnit != null,
      })),
    };
  }

  private wire(r: ReceiptRow) {
    const seePrice = this.can('purchase_price:read');
    return {
      id: r.id,
      code: r.code,
      status: r.status,
      version: r.version,
      supplier: r.supplier,
      location: { id: r.location.id, code: r.location.code, name: r.location.name },
      received_at: r.receivedAt,
      invoice_ref: r.invoiceRef,
      note: r.note,
      created_by: { id: r.creator.id, name: r.creator.staff?.fullName ?? r.creator.email },
      created_at: r.createdAt,
      completed_at: r.completedAt,
      completed_by: r.completedBy,
      cancelled_at: r.cancelledAt,
      cancelled_by: r.cancelledBy,
      cancel_reason: r.cancelReason,
      can_see_price: seePrice,
      costs: seePrice
        ? r.costs.map((c) => ({
            id: c.id,
            type_code: c.typeCode,
            type_name: c.type.name,
            amount: Number(c.amount),
            method: c.method,
            payer: c.payer,
            note: c.note,
            allocated_at: c.allocatedAt,
            reversal_of_id: c.reversalOfId,
          }))
        : [],
      lines: r.lines.map((l) => {
        const base = baseOf(l.sku.saleUnitType);
        const a = accepted(l, base);
        return {
          id: l.id,
          line_no: l.lineNo,
          sku: { id: l.sku.id, sku_code: l.sku.skuCode, name: l.sku.name, sale_unit_type: l.sku.saleUnitType },
          sku_unit: l.skuUnit,
          container_type: l.containerType,
          containers: l.containers,
          container_tare_g: l.containerTareG,
          gross_g: l.grossG,
          net_g: l.netG,
          units: l.units,
          avg_piece_g: l.avgPieceG,
          brix_x10: l.brixX10,
          ripeness_stage: l.ripenessStage,
          qc_result: l.qcResult,
          rejected_g: l.rejectedG,
          rejected_units: l.rejectedUnits,
          reject_reason: l.rejectReason,
          accepted_g: a.g,
          accepted_units: a.units,
          has_price: l.invoicePricePerKg != null || l.invoicePricePerUnit != null,
          ...(seePrice
            ? {
                invoice_price_per_kg: num(l.invoicePricePerKg),
                invoice_price_per_unit: num(l.invoicePricePerUnit),
                invoice_amount: num(invoiceAmount(l, base)),
              }
            : {}),
          expiry_date: day(l.expiryDate),
          batch: l.batch,
        };
      }),
    };
  }
}

const num = (v: bigint | null) => (v == null ? null : Number(v));
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const notFound = () => new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy phiếu nhận');
/** ảnh nhận hàng: ảnh chứng từ giao / thùng hàng, ảnh cân */
const RECEIPT_PHOTO_KINDS = ['PHOTO_RECEIPT', 'PHOTO_WEIGHT'];
const invalid = (message: string, details: Record<string, unknown> = {}) =>
  new AppError('INVALID_REQUEST', message, details);
const versionConflict = (current: number) =>
  new AppError('VERSION_CONFLICT', 'Phiếu vừa được người khác sửa — tải lại rồi thử lại', {
    reason: 'VERSION',
    current_version: current,
  });
