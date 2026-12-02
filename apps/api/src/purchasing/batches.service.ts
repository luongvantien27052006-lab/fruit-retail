import { assertNotInTransit, postCostChange } from '../inventory/cost-posting';
import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';
import { v7 as uuidv7 } from 'uuid';
import type { Principal } from '../common/access';
import { AuditOutboxService, type Tx } from '../common/audit-outbox.service';
import { AppError } from '../common/errors';
import type { RequestStore } from '../common/request-context';
import { escapeLike } from '../catalog/catalog-rules';
import { ScopeService } from '../common/scope.service';
import type { Prisma } from '../generated/prisma/client';
import QRCode from 'qrcode';
import { vnDay } from '../common/stock-db';
import { ReceiptsService } from './receipts.service';

export const BATCH_STATUSES = ['ACTIVE', 'PENDING_COST', 'DEPLETED', 'WRITTEN_OFF'] as const;

export interface BatchListQuery {
  status?: (typeof BATCH_STATUSES)[number];
  sku_id?: string;
  receipt_id?: string;
  q?: string;
  limit: number;
  after?: string;
}
export interface BatchCostInput {
  version: number;
  /** tiền hàng của cả lô (đồng) — hoặc giá theo kg để máy chủ tính trên khối lượng nhận */
  invoice_amount?: number;
  price_per_kg?: number;
  reason?: string | null;
}

/**
 * Lô hàng (CP05 lát 3 — §5.4, §5.5): danh sách (lọc "chờ giá"), nhập / sửa giá nhập. Giá vốn của lô = tiền hàng + chi phí
 * nhập phân bổ; mọi thay đổi ghi `COST_ADJUST` vào sổ kho cùng transaction (ADR-005, trigger kiểm). Sửa giá lô ĐÃ có phát
 * sinh xuất ⇒ chỉ Master + xác thực lại (≤ 5 phút) + lý do + nhật ký (§5.4); báo cáo đã phát hành không tự đổi.
 */
@Injectable()
export class BatchesService {
  constructor(
    @Inject(TransactionHost) private readonly txHost: Tx,
    private readonly ao: AuditOutboxService,
    private readonly receipts: ReceiptsService,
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

  async list(q: BatchListQuery) {
    const locs = await this.receipts.locationFilter('batch:read');
    const where: Prisma.InventoryBatchWhereInput = {
      ...(locs === 'ALL'
        ? {}
        : {
            OR: [
              { receiptLine: { receipt: { locationId: { in: locs } } } },
              { balances: { some: { locationId: { in: locs } } } },
            ],
          }),
      ...(q.status ? { status: q.status } : {}),
      ...(q.sku_id ? { skuId: q.sku_id } : {}),
      ...(q.receipt_id ? { receiptLine: { receiptId: q.receipt_id } } : {}),
      ...(q.q ? { code: { contains: escapeLike(q.q.toUpperCase()) } } : {}),
      ...(q.after ? { id: { lt: q.after } } : {}),
    };
    const rows = await this.tx.inventoryBatch.findMany({
      where,
      orderBy: { id: 'desc' },
      take: q.limit + 1,
      include: BATCH_INCLUDE,
    });
    const page = rows.slice(0, q.limit);
    const seePrice = this.principal().permissions.has('purchase_price:read');
    return {
      items: page.map((b) => wire(b, seePrice)),
      next_after: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  /**
   * Tem lô (§5.3 "in tem lô (QR) dán thùng"): trang HTML in được, mỗi tem có mã QR chứa mã lô (quét ở app kho / bán sỉ để
   * chọn đúng lô), tên mặt hàng, nhà cung cấp, ngày nhận, hạn dùng. Lô ngoài phạm vi ⇒ 404 (không lộ lô tồn tại).
   */
  async batchLabels(q: { batch_ids: string[]; copies: number; layout: 'A4_24' | 'A4_10' }) {
    const locs = await this.receipts.locationFilter('batch:read');
    const rows = await this.tx.inventoryBatch.findMany({
      where: {
        id: { in: q.batch_ids },
        ...(locs === 'ALL'
          ? {}
          : {
              OR: [
                { receiptLine: { receipt: { locationId: { in: locs } } } },
                { balances: { some: { locationId: { in: locs } } } },
              ],
            }),
      },
      include: BATCH_INCLUDE,
    });
    if (rows.length !== new Set(q.batch_ids).size) throw notFound();
    const order = new Map<string, number>();
    q.batch_ids.forEach((id, i) => order.has(id) || order.set(id, i)); // thứ tự theo lần xuất hiện đầu
    rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const cells: string[] = [];
    for (const b of rows) {
      // mã lô theo mẫu B{yyMMdd}-{số} (CHECK) ⇒ chỉ chữ số / chữ B / gạch nối
      const qr = await QRCode.toString(b.code, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' });
      const cell =
        `<div class="label"><div class="qr">${qr}</div><div class="info">` +
        `<div class="code">${esc(b.code)}</div><div class="name">${esc(b.sku.name)}</div>` +
        `<div class="meta">${b.supplier ? `Nhà cung cấp: ${esc(b.supplier.name)}<br>` : ''}` +
        `Ngày nhận: ${esc(viDate(vnDay(b.receivedAt)))}<br>Hạn dùng: ${b.expiryDate ? esc(viDate(day(b.expiryDate) as string)) : 'chưa ghi'}</div>` +
        `</div></div>`;
      for (let i = 0; i < q.copies; i++) cells.push(cell);
    }
    const g = q.layout === 'A4_24' ? { cols: 3, rows: 8, h: 33, qr: 26 } : { cols: 2, rows: 5, h: 54, qr: 44 };
    const perPage = g.cols * g.rows;
    const pages: string[] = [];
    for (let i = 0; i < cells.length; i += perPage)
      pages.push(`<div class="page">${cells.slice(i, i + perPage).join('')}</div>`);
    return {
      count: cells.length,
      html:
        '<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>Tem lô</title><style>' +
        '@page{size:A4;margin:8mm}html,body{margin:0;padding:0;font-family:Arial,sans-serif}' +
        `.page{display:grid;grid-template-columns:repeat(${g.cols},1fr);grid-auto-rows:${g.h}mm;gap:1mm;break-after:page}` +
        '.page:last-child{break-after:auto}' +
        '.label{box-sizing:border-box;height:100%;border:1px dashed #999;padding:1.5mm;overflow:hidden;display:flex;gap:1.5mm}' +
        `.qr{flex:0 0 ${g.qr}mm}.qr svg{width:${g.qr}mm;height:${g.qr}mm;display:block}` +
        '.info{display:flex;flex-direction:column;min-width:0}.code{font-family:monospace;font-size:11pt;font-weight:bold}' +
        '.name{font-size:9pt;font-weight:bold;line-height:1.15;max-height:2.3em;overflow:hidden}.meta{font-size:7pt;color:#333;margin-top:auto}' +
        `</style></head><body>${pages.join('')}</body></html>`,
    };
  }

  /** Loại thùng / sọt và bì chuẩn (danh mục CP04) — màn nhận hàng chọn để tự điền bì */
  async containerTypes() {
    const rows = await this.tx.containerType.findMany({ where: { archivedAt: null }, orderBy: { code: 'asc' } });
    return { items: rows.map((c) => ({ id: c.id, code: c.code, name: c.name, tare_g: c.tareG })) };
  }

  async landedCostTypes() {
    const rows = await this.tx.landedCostType.findMany({ where: { archivedAt: null }, orderBy: [{ sort: 'asc' }] });
    return {
      items: rows.map((t) => ({
        code: t.code,
        name: t.name,
        default_method: t.defaultMethod,
        default_payer: t.defaultPayer,
        refundable_on_return: t.refundableOnReturn,
      })),
    };
  }

  async setCost(id: string, b: BatchCostInput) {
    const p = this.principal();
    const locked = await this.tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM core.inventory_batches WHERE id = ${id}::uuid FOR UPDATE`;
    if (!locked.length) throw notFound();
    const batch = await this.tx.inventoryBatch.findUniqueOrThrow({ where: { id }, include: BATCH_INCLUDE });
    // nơi ghi điều chỉnh giá vốn: vị trí nhận của phiếu (hoặc nơi lô nhập lần đầu). Kiểm phạm vi NGAY SAU khi tải lô —
    // trước mọi kiểm khác (phiên bản, trạng thái, "giá không đổi") để người ngoài phạm vi chỉ nhận 404, không dò được giá
    // (review bảo mật lát 3 vòng 2).
    const first = await this.tx.stockMovement.findFirst({
      where: {
        batchId: id,
        reversalOfId: null,
        qtyG: { gte: 0 },
        qtyUnits: { gte: 0 },
        NOT: { movementType: { in: ['COST_ADJUST', 'COST_EXPENSE'] } },
      },
      orderBy: { createdAt: 'asc' },
      select: { locationId: true },
    });
    const locationId = batch.receiptLine?.receipt.locationId ?? first?.locationId;
    const loc = locationId
      ? await this.tx.location.findUniqueOrThrow({
          where: { id: locationId },
          select: { storeId: true, warehouseId: true },
        })
      : null;
    // phạm vi theo mã quyền (ADR-024): quyền cấp riêng phạm vi cửa hàng / kho không sửa được lô nơi khác
    if (!loc || !(await this.scope.hasLocation('batch:cost_write', loc))) throw notFound();
    if (batch.version !== b.version)
      throw new AppError('VERSION_CONFLICT', 'Lô vừa được người khác sửa — tải lại rồi thử lại', {
        reason: 'VERSION',
        current_version: batch.version,
      });
    if (batch.receiptLine?.receipt.status === 'CANCELLED')
      throw new AppError('INVALID_STATE_TRANSITION', 'Lô thuộc phiếu nhận đã hủy — không nhập giá');
    if (batch.status === 'WRITTEN_OFF')
      throw new AppError('INVALID_STATE_TRANSITION', 'Lô đã hủy hàng — không nhập giá');
    let amount: bigint;
    if (b.invoice_amount != null) amount = BigInt(b.invoice_amount);
    else {
      if (batch.qtyInG <= 0n)
        throw new AppError(
          'INVALID_REQUEST',
          'Lô không có khối lượng nhận — nhập tổng tiền hàng thay cho giá theo kg',
          {
            field: 'invoice_amount',
          },
        );
      amount = (BigInt(b.price_per_kg as number) * batch.qtyInG * 2n + 1000n) / 2000n;
    }
    const old = batch.invoiceAmount;
    if (old != null && old === amount) throw new AppError('INVALID_REQUEST', 'Giá nhập không đổi');
    let delta: bigint;
    let sold = false;
    if (old == null) {
      delta = amount + batch.landedExtraAmount; // lần đầu có giá: ghi cả tiền hàng + chi phí nhập đã phân bổ
    } else {
      // §5.4: sửa giá lô đã có bán ⇒ Master + xác thực lại + lý do
      sold =
        (await this.tx.stockMovement.count({
          where: { batchId: id, NOT: { movementType: { in: ['PURCHASE_IN', 'COST_ADJUST', 'COST_EXPENSE'] } } },
        })) > 0;
      if (!b.reason) throw new AppError('INVALID_REQUEST', 'Sửa giá nhập đã có cần ghi lý do', { field: 'reason' });
      if (sold) {
        if (p.userType !== 'MASTER')
          throw new AppError('ACTION_FORBIDDEN', 'Lô đã có bán / xuất — chỉ Master được sửa giá nhập');
        if (!(p.stepUpUntil && p.stepUpUntil.getTime() > Date.now()))
          throw new AppError('STEP_UP_REQUIRED', 'Lô đã có bán / xuất — cần xác thực lại trước khi sửa giá nhập');
      }
      delta = amount - old;
    }
    // giá trị lô có hàng đang vận chuyển không đổi được giữa chừng (nhận / hủy dùng giá trị lúc xuất)
    await assertNotInTransit(this.tx, [id], 'nhập / sửa giá');
    await this.tx.inventoryBatch.update({
      where: { id },
      data: {
        invoiceAmount: amount,
        ...(batch.status === 'PENDING_COST' ? { status: 'ACTIVE' } : {}),
        version: { increment: 1 },
      },
    });
    // tách phần chênh (CP05 §8): phần còn tồn chỉnh vào từng vị trí, phần đã bán / xuất vào giá vốn ngày ghi nhận
    const split =
      delta !== 0n
        ? await postCostChange(this.tx, {
            batchId: id,
            delta,
            expenseLocationId: locationId as string,
            sourceType: 'batch_cost',
            sourceId: uuidv7(), // mỗi lần nhập / sửa giá là một nguồn riêng
            adjustReason: old == null ? 'COST_ENTERED' : 'COST_CORRECTED',
            expenseReason: old == null ? 'COST_ENTERED_SOLD' : 'COST_CORRECTED_SOLD',
            createdBy: p.userId,
          })
        : { adjusted: 0n, expensed: 0n };
    await this.ao.recordAudit({
      action: old == null ? 'batch.cost_enter' : 'batch.cost_correct',
      resourceType: 'inventory_batch',
      resourceId: id,
      reason: b.reason ?? undefined,
      before: { code: batch.code, status: batch.status, invoice_amount: old?.toString() ?? null },
      after: {
        invoice_amount: amount.toString(),
        cost_adjust: delta.toString(),
        on_stock: split.adjusted.toString(),
        to_cost_of_sold: split.expensed.toString(),
        sold_before_change: sold,
      },
    });
    const after = await this.tx.inventoryBatch.findUniqueOrThrow({ where: { id }, include: BATCH_INCLUDE });
    return wire(after, p.permissions.has('purchase_price:read'));
  }
}

const BATCH_INCLUDE = {
  sku: { select: { id: true, skuCode: true, name: true, saleUnitType: true } },
  supplier: { select: { id: true, code: true, name: true } },
  receiptLine: {
    select: { receiptId: true, receipt: { select: { id: true, code: true, status: true, locationId: true } } },
  },
} satisfies Prisma.InventoryBatchInclude;
type BatchRow = Prisma.InventoryBatchGetPayload<{ include: typeof BATCH_INCLUDE }>;

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const notFound = () => new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy lô');
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
/** 2026-12-02 ⇒ 02/12/2026 */
const viDate = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;

function wire(b: BatchRow, seePrice: boolean) {
  return {
    id: b.id,
    code: b.code,
    status: b.status,
    version: b.version,
    sku: { id: b.sku.id, sku_code: b.sku.skuCode, name: b.sku.name, sale_unit_type: b.sku.saleUnitType },
    supplier: b.supplier,
    receipt: b.receiptLine ? { id: b.receiptLine.receipt.id, code: b.receiptLine.receipt.code } : null,
    received_at: b.receivedAt,
    expiry_date: day(b.expiryDate),
    alert_date: day(b.alertDate),
    stop_sell_app_date: day(b.stopSellAppDate),
    qty_in_g: Number(b.qtyInG),
    qty_in_units: b.qtyInUnits,
    ...(seePrice
      ? {
          invoice_amount: b.invoiceAmount == null ? null : Number(b.invoiceAmount),
          landed_extra_amount: Number(b.landedExtraAmount),
        }
      : {}),
  };
}
