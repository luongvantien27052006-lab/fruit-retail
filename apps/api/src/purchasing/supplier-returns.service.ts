import { postCostChange, revalueAfterCancel } from '../inventory/cost-posting';
import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';
import { v7 as uuidv7 } from 'uuid';
import type { Principal } from '../common/access';
import { AuditOutboxService, type Tx } from '../common/audit-outbox.service';
import { AppError } from '../common/errors';
import type { RequestStore } from '../common/request-context';
import { ScopeService } from '../common/scope.service';
import type { ObjectStorage } from '../infra/object-storage.service';
import { evidenceDownloadUrl } from '../inventory/evidence-photo';
import { escapeLike, stockBase, type SaleUnitType } from '../catalog/catalog-rules';
import type { Prisma } from '../generated/prisma/client';
import { nextCodes, stockWrite, vnDay } from '../common/stock-db';
import { ReceiptsService } from './receipts.service';
import { syncBatchStatus } from '../inventory/stock-ledger';

export interface ReturnLineInput {
  batch_id: string;
  qty_g?: number;
  qty_units?: number;
  /** chi phí nhập nhà cung cấp hoàn lại; bỏ trống ⇒ lấy gợi ý theo tỷ lệ (§21.3.5) */
  refund_landed_amount?: number;
}
export interface ReturnCreate {
  supplier_id: string;
  location_id: string;
  receipt_id?: string | null;
  reason?: string | null;
  lines?: ReturnLineInput[];
}
export interface ReturnListQuery {
  status?: 'DRAFT' | 'COMPLETED' | 'CANCELLED';
  supplier_id?: string;
  q?: string;
  limit: number;
  after?: string;
}

const MAX_LINES = 200;
const INCLUDE = {
  supplier: { select: { id: true, code: true, name: true } },
  location: { select: { id: true, code: true, name: true, storeId: true, warehouseId: true } },
  receipt: { select: { id: true, code: true } },
  creator: { select: { id: true, email: true, staff: { select: { fullName: true } } } },
  lines: {
    orderBy: { id: 'asc' }, // UUID v7: thứ tự thêm (created_at trùng nhau trong một transaction)
    include: {
      batch: {
        select: {
          id: true,
          code: true,
          qtyInG: true,
          qtyInUnits: true,
          invoiceAmount: true,
          landedExtraAmount: true,
          receiptLine: { select: { receiptId: true } },
          sku: { select: { id: true, skuCode: true, name: true, saleUnitType: true } },
        },
      },
    },
  },
} satisfies Prisma.SupplierReturnInclude;
type ReturnRow = Prisma.SupplierReturnGetPayload<{ include: typeof INCLUDE }>;
type BatchInfo = ReturnRow['lines'][number]['batch'];

const roundDiv = (a: bigint, d: bigint) => (a * 2n + d) / (2n * d);
/** tỷ lệ trả của lô: hàng cân theo gam, hàng đếm theo số đơn vị (cùng quy tắc NC-37) */
function ratio(b: Pick<BatchInfo, 'qtyInG' | 'qtyInUnits' | 'sku'>, qtyG: number, qtyUnits: number): [bigint, bigint] {
  return stockBase(b.sku.saleUnitType as SaleUnitType) === 'COUNT'
    ? [BigInt(qtyUnits), BigInt(b.qtyInUnits)]
    : [BigInt(qtyG), b.qtyInG];
}

/**
 * Phiếu trả hàng nhà cung cấp (CP05 lát 4 — §21.3.2, §21.3.5, T31). Vòng đời như phiếu nhận: phiếu tạm ⇒ hoàn thành (ghi
 * `PURCHASE_RETURN`, trừ tồn tại vị trí trả) ⇒ hủy (Master, bút toán đảo). Chi phí nhập hoàn lại: gợi ý = chi phí nhập
 * "nhà cung cấp trả lại khi trả hàng" đã phân bổ vào lô × tỷ lệ trả (làm tròn nửa lên), người có quyền ghi giá sửa được.
 * Giá vốn xuất của phát sinh trả = tiền hàng × tỷ lệ + chi phí hoàn lại; phần chi phí không hoàn ở lại giá vốn phần còn lại.
 * Khóa: phiếu (FOR UPDATE) → các lô (id tăng dần) → số dư (qua trigger sổ kho).
 */
@Injectable()
export class SupplierReturnsService {
  constructor(
    @Inject(TransactionHost) private readonly txHost: Tx,
    private readonly ao: AuditOutboxService,
    private readonly scope: ScopeService,
    private readonly receipts: ReceiptsService,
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
  private can(code: string) {
    return this.principal().permissions.has(code);
  }

  async list(q: ReturnListQuery) {
    const locs = await this.receipts.locationFilter('receipt:read');
    const rows = await this.tx.supplierReturn.findMany({
      where: {
        ...(locs === 'ALL' ? {} : { locationId: { in: locs } }),
        ...(q.status ? { status: q.status } : {}),
        ...(q.supplier_id ? { supplierId: q.supplier_id } : {}),
        ...(q.q ? { code: { contains: escapeLike(q.q.toUpperCase()) } } : {}),
        ...(q.after ? { id: { lt: q.after } } : {}),
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
      include: INCLUDE,
    });
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((r) => this.wire(r)),
      next_after: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(id: string) {
    const r = await this.tx.supplierReturn.findUnique({ where: { id }, include: INCLUDE });
    if (!r || !(await this.scope.hasLocation('receipt:read', r.location))) throw notFound();
    // ảnh hàng lỗi (chuyển từ phiếu hủy — CP06 lát 7b): chỉ ở chi tiết
    const links = await this.tx.fileLink.findMany({
      where: { ownerType: 'supplier_return', ownerId: id },
      select: { fileId: true, file: { select: { capturedAt: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return {
      ...this.wire(r),
      photos: links.map((x) => ({ file_id: x.fileId, line_id: null, captured_at: x.file.capturedAt })),
    };
  }

  /** đường dẫn tải ảnh gắn trên phiếu trả (người xem được phiếu) */
  async photoUrl(id: string, fileId: string, storage: ObjectStorage) {
    const r = await this.tx.supplierReturn.findUnique({ where: { id }, include: INCLUDE });
    if (!r || !(await this.scope.hasLocation('receipt:read', r.location))) throw notFound();
    return evidenceDownloadUrl(this.tx, storage, fileId, [{ ownerType: 'supplier_return', ownerIds: [r.id] }]);
  }

  async create(b: ReturnCreate) {
    const p = this.principal();
    await this.assertSupplier(b.supplier_id);
    await this.assertLocation(b.location_id);
    if (b.receipt_id) await this.assertReceipt(b.receipt_id, b.supplier_id);
    if ((b.lines?.length ?? 0) > MAX_LINES) throw invalid(`Một phiếu trả tối đa ${MAX_LINES} dòng`);
    const lines = [];
    if (new Set((b.lines ?? []).map((l) => l.batch_id)).size !== (b.lines ?? []).length)
      throw invalid('Một lô chỉ ghi một dòng trên phiếu trả', { field: 'lines' });
    for (const l of b.lines ?? [])
      lines.push(await this.lineData(l, b.supplier_id, b.receipt_id ?? null, b.location_id));
    const id = uuidv7();
    const [code] = await nextCodes(this.tx, 'PT', 1); // bộ đếm sau cùng (ERD §6.2)
    await this.tx.supplierReturn.create({
      data: {
        id,
        code: code as string,
        supplierId: b.supplier_id,
        locationId: b.location_id,
        receiptId: b.receipt_id ?? null,
        reason: b.reason ?? null,
        createdBy: p.userId,
      },
    });
    for (const d of lines) await this.tx.supplierReturnLine.create({ data: { id: uuidv7(), returnId: id, ...d } });
    const r = await this.load(id);
    await this.audit('supplier_return.create', r);
    return this.wire(r);
  }

  async update(id: string, version: number, reason: string | null | undefined) {
    await this.lockDraft(id, version);
    await this.tx.supplierReturn.update({ where: { id }, data: { reason, version: { increment: 1 } } });
    const r = await this.load(id);
    await this.audit('supplier_return.update', r);
    return this.wire(r);
  }

  async remove(id: string) {
    const before = await this.lockDraft(id);
    if (before.createdBy !== this.principal().userId)
      throw new AppError('ACTION_FORBIDDEN', 'Chỉ người tạo được xóa phiếu tạm');
    await this.tx.fileLink.deleteMany({ where: { ownerType: 'supplier_return', ownerId: id } });
    await this.tx.supplierReturn.delete({ where: { id } });
    await this.audit('supplier_return.delete', before);
    return { id, deleted: true };
  }

  async addLine(id: string, version: number, l: ReturnLineInput) {
    const r = await this.lockDraft(id, version);
    if (r.lines.length >= MAX_LINES) throw invalid(`Một phiếu trả tối đa ${MAX_LINES} dòng`);
    if (r.lines.some((x) => x.batchId === l.batch_id))
      throw invalid('Lô đã có trên phiếu — sửa dòng thay vì thêm', { field: 'batch_id' });
    const d = await this.lineData(l, r.supplierId, r.receiptId, r.locationId);
    await this.tx.supplierReturnLine.create({ data: { id: uuidv7(), returnId: id, ...d } });
    return this.afterLineChange(id, 'supplier_return.line_add');
  }

  async updateLine(id: string, lineId: string, version: number, l: Omit<ReturnLineInput, 'batch_id'>) {
    const r = await this.lockDraft(id, version);
    const cur = r.lines.find((x) => x.id === lineId);
    if (!cur) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng trả');
    const d = await this.lineData(
      {
        batch_id: cur.batchId,
        qty_g: l.qty_g ?? cur.qtyG,
        qty_units: l.qty_units ?? cur.qtyUnits,
        // đổi lượng mà không gửi chi phí hoàn ⇒ tính lại gợi ý
        refund_landed_amount: l.refund_landed_amount,
      },
      r.supplierId,
      r.receiptId,
      r.locationId,
    );
    await this.tx.supplierReturnLine.update({
      where: { id: lineId },
      data: { qtyG: d.qtyG, qtyUnits: d.qtyUnits, refundLandedAmount: d.refundLandedAmount },
    });
    return this.afterLineChange(id, 'supplier_return.line_update');
  }

  async removeLine(id: string, lineId: string, version: number) {
    const r = await this.lockDraft(id, version);
    if (!r.lines.some((x) => x.id === lineId)) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng trả');
    await this.tx.supplierReturnLine.delete({ where: { id: lineId } });
    return this.afterLineChange(id, 'supplier_return.line_remove');
  }

  /** Hoàn thành: kiểm tồn tại vị trí trả (sau khi khóa lô ⇒ không lọt bán song song), ghi `PURCHASE_RETURN`. */
  async complete(id: string, version: number) {
    const p = this.principal();
    const r = await this.lockDraft(id, version);
    if (!r.lines.length) throw invalid('Phiếu trả chưa có dòng');
    await this.assertSupplier(r.supplierId);
    await this.assertLocation(r.locationId);
    const batchIds = r.lines.map((l) => l.batchId).sort();
    await this.tx
      .$queryRaw`SELECT 1 FROM core.inventory_batches WHERE id = ANY(${batchIds}::uuid[]) ORDER BY id FOR UPDATE`;
    const fresh = await this.load(id); // số liệu lô sau khi khóa
    const bal = await this.tx.stockBalance.findMany({
      where: { locationId: r.locationId, batchId: { in: batchIds } },
      select: { batchId: true, onHandG: true, onHandUnits: true },
    });
    const byBatch = new Map(bal.map((x) => [x.batchId, x]));
    // đã trả trước đó (phiếu trả khác đã hoàn thành) — đọc SAU khi khóa lô
    const prior = await this.tx.supplierReturnLine.findMany({
      where: { batchId: { in: batchIds }, returnId: { not: id }, supplierReturn: { status: 'COMPLETED' } },
      select: { batchId: true, qtyG: true, qtyUnits: true, refundLandedAmount: true },
    });
    const priorOf = (batchId: string) =>
      prior
        .filter((x) => x.batchId === batchId)
        .reduce((s, x) => ({ g: s.g + x.qtyG, u: s.u + x.qtyUnits, refund: s.refund + x.refundLandedAmount }), {
          g: 0,
          u: 0,
          refund: 0n,
        });
    const moves: Prisma.StockMovementUncheckedCreateInput[] = [];
    const today = new Date(vnDay());
    for (const l of [...fresh.lines].sort((x, y) => (x.batchId < y.batchId ? -1 : 1))) {
      const b = l.batch;
      const count = stockBase(b.sku.saleUnitType as SaleUnitType) === 'COUNT';
      const have = byBatch.get(l.batchId);
      // lô chờ giá: trả trước khi có giá làm giá vốn phần còn lại sai vĩnh viễn ⇒ nhập giá trước (review lát 4)
      if (b.invoiceAmount == null)
        throw new AppError('INVALID_STATE_TRANSITION', `Lô ${b.code} chưa có giá nhập — nhập giá trước khi trả`, {
          batch: b.code,
        });
      const pieces = b.sku.saleUnitType === 'PIECE_BY_WEIGHT' && l.qtyUnits > 0;
      const enough = count
        ? (have?.onHandUnits ?? 0) >= l.qtyUnits
        : (have?.onHandG ?? 0n) >= BigInt(l.qtyG) && (!pieces || (have?.onHandUnits ?? 0) >= l.qtyUnits);
      if (!enough)
        throw new AppError('STOCK_INSUFFICIENT', `Lô ${b.code} không đủ tồn tại vị trí trả`, { batch: b.code });
      const before = priorOf(l.batchId);
      if (before.refund + l.refundLandedAmount > b.landedExtraAmount)
        throw invalid(`Lô ${b.code}: tổng chi phí hoàn lại các lần trả vượt chi phí nhập của lô`, { batch: b.code });
      // tiền hàng phần trả tính lũy kế: làm tròn(tổng đã trả sau) − làm tròn(tổng đã trả trước) ⇒ nhiều lần trả không
      // trừ quá tiền hàng của lô (review database lát 4)
      const [num, den] = ratio(b, l.qtyG, l.qtyUnits);
      const [was] = ratio(b, before.g, before.u);
      const cum = (n: bigint) => (n === 0n ? 0n : roundDiv((b.invoiceAmount as bigint) * n, den));
      const goods = den === 0n ? 0n : cum(was + num) - cum(was);
      moves.push({
        id: uuidv7(),
        businessDate: today,
        locationId: r.locationId,
        batchId: l.batchId,
        skuId: b.sku.id,
        movementType: 'PURCHASE_RETURN',
        qtyG: count ? 0n : -BigInt(l.qtyG),
        qtyUnits: count || b.sku.saleUnitType === 'PIECE_BY_WEIGHT' ? -l.qtyUnits : 0,
        // giá vốn xuất = tiền hàng phần trả + chi phí hoàn lại; lô chờ giá ⇒ NULL
        costAmount: -(goods + l.refundLandedAmount),
        sourceType: 'supplier_return',
        sourceId: id,
        sourceLineId: l.id,
        createdBy: p.userId,
      });
    }
    for (const m of moves) await stockWrite(() => this.tx.stockMovement.create({ data: m }));
    // chi phí nhập không được hoàn của phần trả rời khỏi tồn kho vào chi phí (CP05 §8): giá trị tồn tại vị trí trả đưa về
    // đúng giá lô × lượng còn lại; phần dư ghi COST_EXPENSE. Hủy phiếu trả đảo luôn các phát sinh này (cùng nguồn).
    for (const batchId of [...new Set(batchIds)].sort())
      await postCostChange(this.tx, {
        batchId,
        delta: 0n,
        locationIds: [r.locationId],
        expenseLocationId: r.locationId,
        sourceType: 'supplier_return',
        sourceId: id,
        adjustReason: 'RETURN_UNRECOVERED_COST',
        expenseReason: 'RETURN_UNRECOVERED_COST',
        createdBy: p.userId,
      });
    await syncBatchStatus(this.tx, batchIds); // trả hết ⇒ lô hết hàng (CP06 lát 2)
    await this.tx.supplierReturn.update({
      where: { id },
      data: { status: 'COMPLETED', completedBy: p.userId, version: { increment: 1 } },
    });
    const out = await this.load(id);
    await this.audit('supplier_return.complete', out);
    return this.wire(out);
  }

  /** Hủy (Master): bút toán đảo các `PURCHASE_RETURN` — hàng quay lại tồn tại vị trí trả. */
  async cancel(id: string, version: number, reason: string) {
    const p = this.principal();
    const r = await this.lockReturn(id);
    if (r.status !== 'COMPLETED')
      throw new AppError('INVALID_STATE_TRANSITION', 'Chỉ hủy được phiếu trả đã hoàn thành', { status: r.status });
    if (r.version !== version) throw versionConflict(r.version);
    const batchIds = r.lines.map((l) => l.batchId).sort();
    await this.tx
      .$queryRaw`SELECT 1 FROM core.inventory_batches WHERE id = ANY(${batchIds}::uuid[]) ORDER BY id FOR UPDATE`;
    const originals = await this.tx.stockMovement.findMany({
      where: { sourceType: 'supplier_return', sourceId: id, reversalOfId: null, reversedBy: null },
      orderBy: [{ locationId: 'asc' }, { batchId: 'asc' }],
    });
    const today = new Date(vnDay());
    for (const m of originals)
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
            reasonCode: 'RETURN_CANCELLED',
            createdBy: p.userId,
          },
        }),
      );
    await revalueAfterCancel(this.tx, originals, p.userId, 'RETURN_CANCELLED_REVALUE');
    await syncBatchStatus(this.tx, batchIds); // hàng quay lại ⇒ mở lại lô
    await this.tx.supplierReturn.update({
      where: { id },
      data: { status: 'CANCELLED', cancelledBy: p.userId, cancelReason: reason, version: { increment: 1 } },
    });
    const out = await this.load(id);
    await this.ao.recordAudit({
      action: 'supplier_return.cancel',
      resourceType: 'supplier_return',
      resourceId: id,
      reason,
      after: { code: out.code, status: out.status, reversed_movements: originals.length },
    });
    return this.wire(out);
  }

  // ───────────────────────────── nội bộ ─────────────────────────────

  /** Chi phí nhập hoàn lại gợi ý (T31): Σ phân bổ của loại "hoàn lại khi trả hàng" vào lô × tỷ lệ trả */
  private async suggestRefund(b: BatchInfo, qtyG: number, qtyUnits: number): Promise<bigint> {
    const rows = await this.tx.landedCostAllocation.findMany({
      where: { batchId: b.id, entry: { type: { refundableOnReturn: true } } },
      select: { amount: true },
    });
    const refundable = rows.reduce((s, x) => s + x.amount, 0n);
    const [num, den] = ratio(b, qtyG, qtyUnits);
    return refundable === 0n || den === 0n ? 0n : roundDiv(refundable * num, den);
  }

  private async lineData(l: ReturnLineInput, supplierId: string, receiptId: string | null, locationId: string) {
    const b = await this.tx.inventoryBatch.findUnique({
      where: { id: l.batch_id },
      select: INCLUDE.lines.include.batch.select,
    });
    // chỉ trả lô đang có ở vị trí trả — kiểm TRƯỚC mọi kiểm khác: lô nơi khác coi như không thấy, không dò được lượng nhập /
    // nhà cung cấp / phiếu nhận của lô (review lát 4)
    const here = b
      ? await this.tx.stockBalance.findUnique({ where: { locationId_batchId: { locationId, batchId: b.id } } })
      : null;
    if (!b || !here) throw invalid('Không tìm thấy lô ở vị trí trả', { field: 'batch_id' });
    const full = await this.tx.inventoryBatch.findUniqueOrThrow({
      where: { id: l.batch_id },
      select: { supplierId: true },
    });
    if (full.supplierId !== supplierId)
      throw invalid('Lô không phải của nhà cung cấp trên phiếu trả', { field: 'batch_id' });
    if (receiptId && b.receiptLine?.receiptId !== receiptId)
      throw invalid('Lô không thuộc phiếu nhận đã chọn', { field: 'batch_id' });
    const count = stockBase(b.sku.saleUnitType as SaleUnitType) === 'COUNT';
    const qtyG = count ? 0 : (l.qty_g ?? 0);
    // số quả chỉ có nghĩa với hàng đếm và "quả theo cân"; hàng cân khác bỏ qua
    const qtyUnits = count || b.sku.saleUnitType === 'PIECE_BY_WEIGHT' ? (l.qty_units ?? 0) : 0;
    if (!count && qtyUnits > b.qtyInUnits)
      throw invalid('Số quả trả lớn hơn số quả đã nhập của lô', { field: 'qty_units' });
    if (count ? qtyUnits <= 0 : qtyG <= 0)
      throw invalid(count ? 'Hàng đếm phải ghi số lượng trả' : 'Hàng cân phải ghi khối lượng trả (gam)', {
        field: count ? 'qty_units' : 'qty_g',
      });
    if (count ? qtyUnits > b.qtyInUnits : BigInt(qtyG) > b.qtyInG)
      throw invalid('Lượng trả lớn hơn lượng đã nhập của lô', { field: count ? 'qty_units' : 'qty_g' });
    let refund: bigint;
    if (l.refund_landed_amount != null) {
      if (!this.can('purchase_price:write'))
        throw new AppError(
          'ACTION_FORBIDDEN',
          'Bạn không có quyền sửa chi phí nhập hoàn lại — để trống để dùng gợi ý',
          {
            permission: 'purchase_price:write',
          },
        );
      refund = BigInt(l.refund_landed_amount);
      if (refund > b.landedExtraAmount)
        throw invalid('Chi phí hoàn lại lớn hơn chi phí nhập của lô', { field: 'refund_landed_amount' });
    } else refund = await this.suggestRefund(b, qtyG, qtyUnits);
    return { batchId: b.id, skuId: b.sku.id, qtyG, qtyUnits, refundLandedAmount: refund };
  }

  private async lockReturn(id: string) {
    const locked = await this.tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM core.supplier_returns WHERE id = ${id}::uuid FOR UPDATE`;
    if (!locked.length) throw notFound();
    const r = await this.load(id);
    if (!(await this.scope.hasLocation('receipt:create', r.location))) throw notFound();
    return r;
  }

  private async lockDraft(id: string, version?: number) {
    const r = await this.lockReturn(id);
    if (r.status !== 'DRAFT')
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu trả không còn là phiếu tạm — không sửa được', {
        status: r.status,
      });
    if (version !== undefined && r.version !== version) throw versionConflict(r.version);
    return r;
  }

  private async afterLineChange(id: string, action: string) {
    await this.tx.supplierReturn.update({ where: { id }, data: { version: { increment: 1 } } });
    const r = await this.load(id);
    await this.audit(action, r);
    return this.wire(r);
  }

  private load(id: string): Promise<ReturnRow> {
    return this.tx.supplierReturn.findUniqueOrThrow({ where: { id }, include: INCLUDE });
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
      throw invalid('Không tìm thấy vị trí hoặc vị trí ngoài phạm vi của bạn', { field: 'location_id' });
    if (l.archivedAt || l.type === 'IN_TRANSIT')
      throw invalid('Vị trí đã lưu trữ hoặc là vị trí "đang vận chuyển"', { field: 'location_id' });
  }

  private async assertReceipt(id: string, supplierId: string) {
    const r = await this.tx.goodsReceipt.findUnique({
      where: { id },
      select: { supplierId: true, status: true, location: { select: { storeId: true, warehouseId: true } } },
    });
    if (!r || !(await this.scope.hasLocation('receipt:read', r.location)))
      throw invalid('Không tìm thấy phiếu nhận', { field: 'receipt_id' });
    if (r.supplierId !== supplierId || r.status !== 'COMPLETED')
      throw invalid('Phiếu nhận phải đã hoàn thành và cùng nhà cung cấp', { field: 'receipt_id' });
  }

  private audit(action: string, r: ReturnRow) {
    return this.ao.recordAudit({
      action,
      resourceType: 'supplier_return',
      resourceId: r.id,
      after: {
        code: r.code,
        status: r.status,
        version: r.version,
        lines: r.lines.map((l) => ({ batch: l.batch.code, qty_g: l.qtyG, qty_units: l.qtyUnits })),
      },
    });
  }

  private wire(r: ReturnRow) {
    const seePrice = this.can('purchase_price:read');
    return {
      id: r.id,
      code: r.code,
      status: r.status,
      version: r.version,
      supplier: r.supplier,
      location: { id: r.location.id, code: r.location.code, name: r.location.name },
      receipt: r.receipt,
      reason: r.reason,
      created_by: { id: r.creator.id, name: r.creator.staff?.fullName ?? r.creator.email },
      created_at: r.createdAt,
      completed_at: r.completedAt,
      cancelled_at: r.cancelledAt,
      cancel_reason: r.cancelReason,
      can_see_price: seePrice,
      lines: r.lines.map((l) => ({
        id: l.id,
        batch: { id: l.batch.id, code: l.batch.code },
        sku: {
          id: l.batch.sku.id,
          sku_code: l.batch.sku.skuCode,
          name: l.batch.sku.name,
          sale_unit_type: l.batch.sku.saleUnitType,
        },
        qty_g: l.qtyG,
        qty_units: l.qtyUnits,
        ...(seePrice ? { refund_landed_amount: Number(l.refundLandedAmount) } : {}),
      })),
    };
  }
}

const notFound = () => new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy phiếu trả');
const invalid = (message: string, details: Record<string, unknown> = {}) =>
  new AppError('INVALID_REQUEST', message, details);
const versionConflict = (current: number) =>
  new AppError('VERSION_CONFLICT', 'Phiếu trả vừa được người khác sửa — tải lại rồi thử lại', {
    reason: 'VERSION',
    current_version: current,
  });
