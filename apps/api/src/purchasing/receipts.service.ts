import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';
import { v7 as uuidv7 } from 'uuid';
import type { Principal } from '../common/access';
import { AuditOutboxService, type Tx } from '../common/audit-outbox.service';
import { AppError } from '../common/errors';
import type { RequestStore } from '../common/request-context';
import { ScopeService } from '../common/scope.service';
import { stockBase, type SaleUnitType } from '../catalog/catalog-rules';
import type { Prisma } from '../generated/prisma/client';
import { addDays, nextCodes, purchasingWrite, vnDay } from './purchasing-db';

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

/** Lượng nhận được (sau khi loại ra) của một dòng */
const accepted = (l: {
  netG: number;
  rejectedG: number;
  units: number | null;
  rejectedUnits: number;
  qcResult: string;
}) => ({
  g: l.qcResult === 'FAIL' ? 0 : l.netG - l.rejectedG,
  units: l.qcResult === 'FAIL' ? 0 : (l.units ?? 0) - l.rejectedUnits,
});

/**
 * Tiền hàng của lô theo chứng từ nhà cung cấp, tính trên phần NHẬN (phần loại ra không trả tiền — trả lại nhà cung cấp):
 * - giá theo kg: giá × gam nhận / 1000;
 * - giá theo đơn vị mua (thùng, sọt — §5.3 "đ/thùng"): giá × số thùng × (gam nhận / gam tịnh) — phần loại ra trừ theo tỷ lệ.
 * Làm tròn nửa lên tới đồng (số nguyên, ADR-004). Không có giá ⇒ NULL (lô chờ giá).
 */
export function invoiceAmount(l: {
  netG: number;
  rejectedG: number;
  containers: number;
  qcResult: string;
  invoicePricePerKg: bigint | null;
  invoicePricePerUnit: bigint | null;
}): bigint | null {
  const g = BigInt(l.qcResult === 'FAIL' ? 0 : l.netG - l.rejectedG);
  if (l.invoicePricePerKg != null) return (l.invoicePricePerKg * g * 2n + 1000n) / 2000n;
  if (l.invoicePricePerUnit != null) {
    const net = BigInt(l.netG);
    if (net === 0n) return 0n;
    return (l.invoicePricePerUnit * BigInt(l.containers) * g * 2n + net) / (2n * net);
  }
  return null;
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
      ...(q.q ? { OR: [{ code: { contains: q.q.toUpperCase() } }, { invoiceRef: { contains: q.q } }] } : {}),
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
    return this.wire(r);
  }

  // ───────────────────────────── phiếu tạm ─────────────────────────────

  async create(b: ReceiptCreate) {
    const p = this.principal();
    await this.assertSupplier(b.supplier_id);
    await this.assertLocation(b.location_id);
    if ((b.lines?.length ?? 0) > MAX_LINES) throw invalid(`Một phiếu tối đa ${MAX_LINES} dòng`);
    const id = uuidv7();
    const [code] = await nextCodes(this.tx, 'PN', 1);
    await this.tx.goodsReceipt.create({
      data: {
        id,
        code: code as string,
        supplierId: b.supplier_id,
        locationId: b.location_id,
        receivedAt: b.received_at ? this.receivedAt(b.received_at) : new Date(),
        invoiceRef: b.invoice_ref ?? null,
        note: b.note ?? null,
        createdBy: p.userId,
      },
    });
    let lineNo = 0;
    for (const l of b.lines ?? []) await this.insertLine(id, ++lineNo, l);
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
      before: this.auditView(before),
    });
    return { id, deleted: true };
  }

  async addLine(id: string, version: number, l: LineInput) {
    const before = await this.lockDraft(id, version);
    if (before.lines.length >= MAX_LINES) throw invalid(`Một phiếu tối đa ${MAX_LINES} dòng`);
    const lineNo = before.lines.reduce((m, x) => Math.max(m, x.lineNo), 0) + 1;
    await this.insertLine(id, lineNo, l);
    await this.bump(id);
    return this.afterChange(id, 'goods_receipt.line_add', before);
  }

  async updateLine(id: string, lineId: string, version: number, l: Partial<LineInput>) {
    const before = await this.lockDraft(id, version);
    const cur = before.lines.find((x) => x.id === lineId);
    if (!cur) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng hàng');
    if (PRICE_FIELDS.some((k) => l[k] !== undefined)) this.assertPriceWrite();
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
    const data = await this.lineData(merged, false);
    await this.tx.goodsReceiptLine.update({ where: { id: lineId }, data });
    await this.bump(id);
    return this.afterChange(id, 'goods_receipt.line_update', before);
  }

  async removeLine(id: string, lineId: string, version: number) {
    const before = await this.lockDraft(id, version);
    if (!before.lines.some((x) => x.id === lineId))
      throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng hàng');
    await this.tx.fileLink.deleteMany({ where: { ownerType: 'goods_receipt_line', ownerId: lineId } });
    await this.tx.goodsReceiptLine.delete({ where: { id: lineId } });
    await this.bump(id);
    return this.afterChange(id, 'goods_receipt.line_remove', before);
  }

  // ───────────────────────────── hoàn thành / hủy ─────────────────────────────

  /**
   * Hoàn thành: mỗi dòng đạt (đạt hết / đạt một phần) tạo 1 lô mã `B{yyMMdd}-{số}` với lượng nhận = tịnh − loại ra, 3 mốc
   * ngày (§21.3.7) và ghi `PURCHASE_IN` vào vị trí nhận. Dòng "không đạt" không tạo lô (trả toàn bộ cho nhà cung cấp).
   */
  async complete(id: string, version: number) {
    const before = await this.lockDraft(id, version);
    if (!before.lines.length) throw invalid('Phiếu chưa có dòng hàng');
    const p = this.principal();
    const skus = await this.tx.sku.findMany({
      where: { id: { in: [...new Set(before.lines.map((l) => l.skuId))] } },
      select: {
        id: true,
        saleUnitType: true,
        shelfLifeDays: true,
        alertDaysBeforeExpiry: true,
        stopAppDaysBeforeExpiry: true,
        archivedAt: true,
      },
    });
    const skuById = new Map(skus.map((s) => [s.id, s]));
    const passing = before.lines.filter((l) => l.qcResult !== 'FAIL');
    for (const l of passing) {
      const a = accepted(l);
      const base = stockBase(skuById.get(l.skuId)?.saleUnitType as SaleUnitType);
      if (base === 'COUNT' ? a.units <= 0 : a.g <= 0)
        throw invalid(`Dòng ${l.lineNo}: không còn lượng nhận sau khi loại ra`, { line_no: l.lineNo });
    }
    await this.tx.goodsReceipt.update({
      where: { id },
      data: { status: 'COMPLETED', completedBy: p.userId, version: { increment: 1 } },
    });
    const received = vnDay(before.receivedAt);
    const codes = await nextCodes(this.tx, 'B', passing.length);
    const batches = passing.map((l, i) => {
      const s = skuById.get(l.skuId);
      const a = accepted(l);
      const count = stockBase(s?.saleUnitType as SaleUnitType) === 'COUNT';
      const expiry = day(l.expiryDate) ?? (s?.shelfLifeDays != null ? addDays(received, s.shelfLifeDays) : null);
      const amount = invoiceAmount(l);
      const brix = l.brixX10.length ? Math.round(l.brixX10.reduce((x, y) => x + y, 0) / l.brixX10.length) : null;
      return {
        line: l,
        id: uuidv7(),
        code: codes[i] as string,
        expiry,
        amount,
        brix,
        qtyG: count ? 0 : a.g,
        qtyUnits: a.units,
        // hàng đếm: tồn theo số đơn vị; vẫn lưu khối lượng nhận trên lô
        batchG: a.g,
        alert: expiry && s?.alertDaysBeforeExpiry != null ? addDays(expiry, -s.alertDaysBeforeExpiry) : null,
        stopApp: expiry && s?.stopAppDaysBeforeExpiry != null ? addDays(expiry, -s.stopAppDaysBeforeExpiry) : null,
      };
    });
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
          qtyInUnits: b.qtyUnits,
          invoiceAmount: b.amount,
          status: b.amount == null ? 'PENDING_COST' : 'ACTIVE',
        },
      });
    }
    // phát sinh theo (vị trí, lô) tăng dần — thứ tự khóa số dư (ERD §6.2); cùng một vị trí ⇒ theo mã lô
    const today = vnDay();
    for (const b of [...batches].sort((x, y) => (x.id < y.id ? -1 : 1))) {
      await purchasingWrite(() =>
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
            costAmount: b.amount,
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
                        WHERE m.batch_id = b.id AND NOT (m.source_type = 'goods_receipt' AND m.source_id = ${id}::uuid))
               OR EXISTS (SELECT 1 FROM core.supplier_return_lines s WHERE s.batch_id = b.id))
        ORDER BY b.code`;
      if (downstream.length)
        throw new AppError(
          'DOCUMENT_HAS_DOWNSTREAM',
          `Không hủy được: hàng của lô ${downstream.map((d) => d.code).join(', ')} đã được xuất tiếp hoặc điều chỉnh — chỉ được điều chỉnh, không hủy phiếu`,
          { batches: downstream.map((d) => d.code) },
        );
    }
    const originals = await this.tx.stockMovement.findMany({
      where: { sourceType: 'goods_receipt', sourceId: id, movementType: 'PURCHASE_IN', reversalOfId: null },
      orderBy: [{ locationId: 'asc' }, { batchId: 'asc' }],
    });
    const today = new Date(vnDay());
    for (const m of originals) {
      await purchasingWrite(() =>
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

  // ───────────────────────────── nội bộ ─────────────────────────────

  private async lockReceipt(id: string) {
    const locked = await this.tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM core.goods_receipts WHERE id = ${id}::uuid FOR UPDATE`;
    if (!locked.length) throw notFound();
    const r = await this.load(id);
    if (!(await this.scope.hasLocation('receipt:create', r.location))) throw notFound();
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

  private async insertLine(receiptId: string, lineNo: number, l: LineInput) {
    if (PRICE_FIELDS.some((k) => l[k] != null)) this.assertPriceWrite();
    const data = await this.lineData(l, true);
    await this.tx.goodsReceiptLine.create({
      data: { id: uuidv7(), receiptId, lineNo, ...data } as Prisma.GoodsReceiptLineUncheckedCreateInput,
    });
  }

  /** Kiểm + tính dòng: tịnh = cả bì − số thùng × bì (§5.3); trả dữ liệu ghi (khóa SKU FOR SHARE — chặn lưu trữ song song). */
  private async lineData(l: LineInput, isNew: boolean): Promise<Prisma.GoodsReceiptLineUncheckedUpdateInput> {
    const sku = await this.tx.$queryRaw<{ sale_unit_type: SaleUnitType; archived: boolean }[]>`
      SELECT sale_unit_type, archived_at IS NOT NULL AS archived FROM core.skus WHERE id = ${l.sku_id}::uuid FOR SHARE`;
    const s = sku[0];
    if (!s) throw invalid('Không tìm thấy mặt hàng', { field: 'sku_id' });
    if (s.archived && isNew) throw invalid('Mặt hàng đã lưu trữ', { field: 'sku_id' });
    const base = stockBase(s.sale_unit_type);
    if (base === 'NONE') throw invalid('Mặt hàng không quản lý tồn kho (combo / dịch vụ)', { field: 'sku_id' });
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
    if (l.invoice_price_per_kg != null && l.invoice_price_per_unit != null)
      throw invalid('Chỉ ghi một kiểu giá: theo kg hoặc theo đơn vị mua', { field: 'invoice_price_per_unit' });
    if (l.invoice_price_per_unit != null && !(l.sku_unit_id && containers > 0))
      throw invalid('Giá theo đơn vị mua cần chọn đơn vị mua và nhập số thùng', { field: 'invoice_price_per_unit' });
    if (l.expiry_date && l.expiry_date < vnDay()) throw invalid('Hạn dùng đã qua', { field: 'expiry_date' });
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
  private async locationFilter(permission: string): Promise<'ALL' | string[]> {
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
      lines: r.lines.map((l) => {
        const a = accepted(l);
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
                invoice_amount: num(invoiceAmount(l)),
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
const invalid = (message: string, details: Record<string, unknown> = {}) =>
  new AppError('INVALID_REQUEST', message, details);
const versionConflict = (current: number) =>
  new AppError('VERSION_CONFLICT', 'Phiếu vừa được người khác sửa — tải lại rồi thử lại', {
    reason: 'VERSION',
    current_version: current,
  });
