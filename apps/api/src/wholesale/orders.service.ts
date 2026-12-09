import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost, Transactional } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';
import { v7 as uuidv7 } from 'uuid';
import { PiiCipher } from '../auth/pii-cipher';
import type { Principal } from '../common/access';
import { AuditOutboxService, type Tx } from '../common/audit-outbox.service';
import { AppError } from '../common/errors';
import type { RequestStore } from '../common/request-context';
import { nextCodes, vnDay } from '../common/stock-db';
import type { Prisma } from '../generated/prisma/client';
import { maskPhone, normalizeSupplierPhone } from '../org/suppliers.service';
import { wholesaleAddressAad } from './customers.service';
import { NOT_WHOLESALE, PER_KG_TYPES, PriceListsService } from './price-lists.service';
import { invalid, isoDate, notFound, versionConflict, wholesaleWrite } from './wholesale-db';

export type DeliveryMethod = 'SELF_PICKUP' | 'INTERNAL_SHIPPER' | 'OTHER';

export interface OrderLineInput {
  sku_id: string;
  ordered_g?: number;
  ordered_units?: number;
  sku_unit_id?: string | null;
  unit_qty?: number | null;
  price_per_kg?: number | null;
  price_per_unit?: number | null;
  spec_note?: string | null;
}
interface HeaderInput {
  location_id?: string;
  delivery_date?: string | null;
  delivery_window?: string | null;
  delivery_address?: string | null;
  recipient_name?: string | null;
  recipient_phone?: string | null;
  delivery_method?: DeliveryMethod | null;
  delivery_party?: string | null;
  discount_bps?: number | null;
  discount_amount?: number | null;
  shipping_fee?: number;
  packing_fee?: number;
  note?: string | null;
}
export interface OrderCreate extends HeaderInput {
  customer_id: string;
  location_id: string;
  lines: OrderLineInput[];
}
export interface OrderUpdate extends HeaderInput {
  version: number;
  /** thay toàn bộ dòng (chỉ đơn tạm) */
  lines?: OrderLineInput[];
}

export const orderAddressAad = (id: string) => `wholesale_orders:delivery_address_enc:${id}`;
export const orderPhoneAad = (id: string) => `wholesale_orders:recipient_phone_enc:${id}`;

const withAll = {
  customer: { select: { id: true, code: true, name: true, archivedAt: true } },
  location: { select: { id: true, code: true, name: true, storeId: true, warehouseId: true } },
  lines: {
    include: {
      sku: { select: { skuCode: true, name: true, saleUnitType: true } },
      skuUnit: { select: { name: true } },
    },
    orderBy: { lineNo: 'asc' },
  },
} satisfies Prisma.WholesaleOrderInclude;
export type OrderRow = Prisma.WholesaleOrderGetPayload<{ include: typeof withAll }>;

const n = (v: bigint | null) => (v === null ? null : Number(v));
/** thành tiền dự kiến của dòng theo số đặt (cùng công thức với DB: round_half_up) */
export const lineEstimate = (l: {
  pricePerKg: bigint | null;
  pricePerUnit: bigint | null;
  orderedG: bigint;
  orderedUnits: number;
}) =>
  l.pricePerKg !== null ? (l.pricePerKg * l.orderedG + 500n) / 1000n : (l.pricePerUnit ?? 0n) * BigInt(l.orderedUnits);
/** core.wholesale_total */
export function wholesaleTotal(sub: bigint, bps: number | null, amt: bigint | null, ship: bigint, pack: bigint) {
  const disc = amt ?? (sub * BigInt(bps ?? 0) + 5000n) / 10000n;
  const after = sub - disc;
  return (after > 0n ? after : 0n) + ship + pack;
}

/** Trạng thái còn "mở" (chưa giao xong, chưa hủy) — tính vào mức nợ dự kiến khi xét hạn mức (T15) */
const OPEN = ['CONFIRMED', 'PICKING', 'READY', 'DELIVERING'] as const;
/** trần tiền một đơn (100 tỉ đồng) — giữ số trả về trong vùng số nguyên chính xác của JSON */
const MAX_TOTAL = 100_000_000_000n;

/**
 * Đơn sỉ (CP16 lát 3, §9.1–§9.3): lên đơn tạm (giá từ bảng giá của khách; sửa giá có nhật ký), xác nhận (cảnh báo tồn,
 * hạn mức công nợ T15 — vượt chỉ Master xác nhận kèm lý do), hủy (Master, có lý do). Soạn / giao / thu: lát 4–5.
 * Thứ tự khóa (CP16 §1): khách sỉ → đơn sỉ → … → mã chứng từ.
 */
@Injectable()
export class WholesaleOrdersService {
  constructor(
    @Inject(TransactionHost) private readonly txHost: Tx,
    private readonly ao: AuditOutboxService,
    private readonly cipher: PiiCipher,
    private readonly cls: ClsService<RequestStore>,
    private readonly prices: PriceListsService,
  ) {}

  private get tx() {
    return this.txHost.tx;
  }

  private principal(): Principal {
    const p = this.cls.get('principal');
    if (!p) throw new AppError('AUTHENTICATION_REQUIRED', 'Cần đăng nhập');
    return p;
  }

  private dec(buf: Uint8Array | null, aad: string) {
    return buf ? this.cipher.decrypt(buf, aad).toString('utf8') : null;
  }

  // ───────── đọc ─────────

  wire(o: OrderRow, extra: Record<string, unknown> = {}) {
    const phone = this.dec(o.recipientPhoneEnc, orderPhoneAad(o.id));
    const est = o.lines.reduce((s, l) => s + lineEstimate(l), 0n);
    return {
      id: o.id,
      code: o.code,
      status: o.status,
      customer: { id: o.customer.id, code: o.customer.code, name: o.customer.name },
      location: { id: o.location.id, code: o.location.code, name: o.location.name },
      delivery_date: isoDate(o.deliveryDate),
      delivery_window: o.deliveryWindow,
      delivery_address: this.dec(o.deliveryAddressEnc, orderAddressAad(o.id)),
      recipient_name: o.recipientName,
      recipient_phone: phone,
      recipient_phone_masked: phone ? maskPhone(phone) : null,
      delivery_method: o.deliveryMethod,
      delivery_party: o.deliveryParty,
      discount_bps: o.discountBps,
      discount_amount: n(o.discountAmount),
      shipping_fee: Number(o.shippingFee),
      packing_fee: Number(o.packingFee),
      /** tạm tính theo số đặt (đơn tạm: tính lại mỗi lần đọc; sau xác nhận: tiền dự kiến đã chốt ở `estimated_total`) */
      ordered_subtotal: Number(est),
      estimated_total: n(o.estimatedTotal),
      actual_subtotal: n(o.actualSubtotal),
      actual_total: n(o.actualTotal),
      paid_amount: Number(o.paidAmount),
      due_date: isoDate(o.dueDate),
      credit_override_reason: o.creditOverrideReason,
      credit_override_by: o.creditOverrideBy,
      note: o.note,
      version: o.version,
      created_by: o.createdBy,
      created_at: o.createdAt.toISOString(),
      updated_at: o.updatedAt.toISOString(),
      confirmed_at: o.confirmedAt?.toISOString() ?? null,
      cancelled_at: o.cancelledAt?.toISOString() ?? null,
      cancel_reason: o.cancelReason,
      lines: o.lines.map((l) => ({
        id: l.id,
        line_no: l.lineNo,
        sku_id: l.skuId,
        sku_code: l.sku.skuCode,
        sku_name: l.sku.name,
        sale_unit_type: l.sku.saleUnitType,
        sku_unit_id: l.skuUnitId,
        sku_unit_name: l.skuUnit?.name ?? null,
        unit_qty: l.unitQty,
        ordered_g: Number(l.orderedG),
        ordered_units: l.orderedUnits,
        price_per_kg: n(l.pricePerKg),
        price_per_unit: n(l.pricePerUnit),
        list_price: n(l.listPrice),
        price_overridden: l.listPrice === null || l.listPrice !== (l.pricePerKg ?? l.pricePerUnit),
        spec_note: l.specNote,
        estimated_amount: Number(lineEstimate(l)),
        actual_g: n(l.actualG),
        actual_units: l.actualUnits,
        amount: n(l.amount),
      })),
      ...extra,
    };
  }

  load(id: string) {
    return this.tx.wholesaleOrder.findUnique({ where: { id }, include: withAll });
  }

  async list(q: { status?: string; customer_id?: string; q?: string; limit: number; after?: string }) {
    const rows = await this.tx.wholesaleOrder.findMany({
      where: {
        ...(q.status ? { status: q.status as OrderRow['status'] } : {}),
        ...(q.customer_id ? { customerId: q.customer_id } : {}),
        ...(q.q ? { code: { contains: q.q.toUpperCase() } } : {}),
        ...(q.after ? { id: { lt: q.after } } : {}),
      },
      include: {
        customer: { select: { id: true, code: true, name: true } },
        location: { select: { id: true, code: true, name: true } },
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((o) => ({
        id: o.id,
        code: o.code,
        status: o.status,
        customer: o.customer,
        location: o.location,
        delivery_date: isoDate(o.deliveryDate),
        estimated_total: n(o.estimatedTotal),
        actual_total: n(o.actualTotal),
        paid_amount: Number(o.paidAmount),
        due_date: isoDate(o.dueDate),
        version: o.version,
        created_at: o.createdAt.toISOString(),
      })),
      next_after: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  /** SQL thô (hạn mức, thiếu tồn) cần transaction — chốt chặn ghi ngoài transaction (tx-prisma.ts); chỉ đọc */
  @Transactional()
  async get(id: string) {
    const o = await this.load(id);
    if (!o) throw notFound('Không tìm thấy đơn sỉ');
    const open = o.status === 'DRAFT' || o.status === 'CONFIRMED';
    return this.wire(o, {
      credit: open ? await this.credit(o.customerId, o.id, o.estimatedTotal ?? this.estimate(o)) : null,
      stock_shortages: open ? await this.shortages(o) : [],
    });
  }

  // ───────── kiểm tra ─────────

  private estimate(o: Pick<OrderRow, 'lines' | 'discountBps' | 'discountAmount' | 'shippingFee' | 'packingFee'>) {
    const sub = o.lines.reduce((s, l) => s + lineEstimate(l), 0n);
    return wholesaleTotal(sub, o.discountBps, o.discountAmount, o.shippingFee, o.packingFee);
  }

  /**
   * Hạn mức công nợ (T15): mức nợ dự kiến = số dư + tiền các đơn khác còn mở (đã xác nhận → đang giao; tiền thực nếu đã
   * soạn xong, không thì tiền dự kiến) + tiền đơn này. Nợ quá hạn = đơn đã giao quá hạn trả còn thiếu tiền.
   */
  private async credit(customerId: string, orderId: string, thisTotal: bigint) {
    const c = await this.tx.wholesaleCustomer.findUniqueOrThrow({
      where: { id: customerId },
      select: { creditLimit: true, balanceAmount: true },
    });
    const [r] = await this.tx.$queryRaw<{ open: bigint | null; overdue: bigint | null }[]>`
      SELECT
        (SELECT sum(COALESCE(actual_total, estimated_total, 0))::bigint FROM core.wholesale_orders
          WHERE customer_id = ${customerId}::uuid AND id <> ${orderId}::uuid
            AND status::text = ANY(${[...OPEN]}::text[])) AS open,
        (SELECT sum(actual_total - paid_amount)::bigint FROM core.wholesale_orders
          WHERE customer_id = ${customerId}::uuid AND status IN ('DELIVERED', 'PARTIALLY_PAID')
            AND due_date < ${vnDay()}::date) AS overdue`;
    const exposure = c.balanceAmount + BigInt(r?.open ?? 0) + thisTotal;
    const overdue = BigInt(r?.overdue ?? 0);
    const over = c.creditLimit !== null && exposure > c.creditLimit;
    return {
      credit_limit: n(c.creditLimit),
      balance_amount: Number(c.balanceAmount),
      exposure: Number(exposure),
      over_limit: over,
      overdue_amount: Number(overdue),
      needs_override: over || overdue > 0n,
    };
  }

  /** Tồn khả dụng ở nơi xuất (lô còn bán được cho đơn sỉ vào ngày giao) so với số đặt — chỉ cảnh báo, không giữ tồn. */
  private async shortages(o: Pick<OrderRow, 'locationId' | 'deliveryDate' | 'lines'>) {
    if (!o.lines.length) return [];
    const need = new Map<string, { g: bigint; u: number; code: string; name: string }>();
    for (const l of o.lines) {
      const x = need.get(l.skuId) ?? { g: 0n, u: 0, code: l.sku.skuCode, name: l.sku.name };
      x.g += l.orderedG;
      x.u += l.orderedUnits;
      need.set(l.skuId, x);
    }
    const day = isoDate(o.deliveryDate) ?? vnDay();
    const have = await this.tx.$queryRaw<{ sku_id: string; g: bigint; u: bigint }[]>`
      SELECT b.sku_id, sum(b.on_hand_g)::bigint AS g, sum(b.on_hand_units)::bigint AS u
        FROM core.stock_balances b JOIN core.inventory_batches ib ON ib.id = b.batch_id
       WHERE b.location_id = ${o.locationId}::uuid AND b.sku_id = ANY(${[...need.keys()]}::uuid[])
         AND ib.status IN ('ACTIVE', 'PENDING_COST')
         AND (ib.expiry_date IS NULL OR ib.expiry_date >= ${day}::date)
         AND (ib.stop_sell_app_date IS NULL OR ib.stop_sell_app_date > ${day}::date)
         AND (b.on_hand_g > 0 OR b.on_hand_units > 0)
       GROUP BY b.sku_id`;
    const byId = new Map(have.map((h) => [h.sku_id, h]));
    const out = [];
    for (const [skuId, x] of need) {
      const h = byId.get(skuId);
      const g = h?.g ?? 0n;
      const u = Number(h?.u ?? 0n);
      if (g < x.g || u < x.u)
        out.push({
          sku_id: skuId,
          sku_code: x.code,
          sku_name: x.name,
          ordered_g: Number(x.g),
          ordered_units: x.u,
          available_g: Number(g),
          available_units: u,
        });
    }
    return out;
  }

  private async assertLocation(id: string) {
    const l = await this.tx.location.findUnique({ where: { id }, select: { type: true, archivedAt: true } });
    if (!l) throw invalid('Không tìm thấy nơi xuất', { field: 'location_id' });
    if (l.archivedAt) throw invalid('Nơi xuất đã lưu trữ', { field: 'location_id' });
    if (l.type === 'IN_TRANSIT') throw invalid('Không xuất đơn sỉ từ vị trí đang vận chuyển', { field: 'location_id' });
  }

  /** Dòng nhập ⇒ dữ liệu chèn: kiểu số lượng theo kiểu bán, quy đổi đơn vị đặt, giá từ bảng giá (hoặc giá nhập tay). */
  private async buildLines(customerId: string, day: string, lines: OrderLineInput[]) {
    if (!lines.length) return [];
    const skuIds = [...new Set(lines.map((l) => l.sku_id))];
    const skus = new Map(
      (
        await this.tx.sku.findMany({
          where: { id: { in: skuIds } },
          select: { id: true, skuCode: true, saleUnitType: true, archivedAt: true },
        })
      ).map((s) => [s.id, s]),
    );
    const unitIds = lines.map((l) => l.sku_unit_id).filter((x): x is string => !!x);
    const units = new Map(
      (
        await this.tx.skuUnit.findMany({
          where: { id: { in: unitIds } },
          select: { id: true, skuId: true, factorG: true, factorUnits: true, archivedAt: true },
        })
      ).map((u) => [u.id, u]),
    );
    const list = await this.prices.pricesFor(customerId, skuIds, day);
    return lines.map((l, i) => {
      const field = `lines[${i}]`;
      const s = skus.get(l.sku_id);
      if (!s) throw invalid('Không tìm thấy mặt hàng', { field });
      if (s.archivedAt) throw invalid(`Mặt hàng ${s.skuCode} đã lưu trữ`, { field });
      if (NOT_WHOLESALE.has(s.saleUnitType))
        throw invalid(`Mặt hàng ${s.skuCode} là giỏ quà / dịch vụ — không bán trên đơn sỉ`, { field });
      const perKg = PER_KG_TYPES.has(s.saleUnitType);
      let g = BigInt(l.ordered_g ?? 0);
      let u = l.ordered_units ?? 0;
      if (l.sku_unit_id) {
        const su = units.get(l.sku_unit_id);
        if (!su || su.skuId !== s.id) throw invalid('Đơn vị đặt không thuộc mặt hàng', { field });
        if (su.archivedAt) throw invalid('Đơn vị đặt đã lưu trữ', { field });
        if (!l.unit_qty) throw invalid('Thiếu số lượng theo đơn vị đặt', { field });
        const fixed = su.factorG !== null || su.factorUnits !== null;
        const fg = BigInt((su.factorG ?? 0) * l.unit_qty);
        const fu = (su.factorUnits ?? 0) * l.unit_qty;
        if (!l.ordered_g && !l.ordered_units) {
          // chưa ghi số đặt theo đơn vị gốc ⇒ quy đổi theo hệ số của đơn vị đặt
          if (!fixed) throw invalid('Đơn vị đặt không có hệ số cố định — ghi số gam / số đơn vị đặt', { field });
          g = fg;
          u = fu;
        } else if (fixed && (g !== fg || u !== fu))
          // có hệ số cố định ⇒ số gốc phải khớp, tránh "3 thùng" mà chỉ 1.000 g
          throw invalid('Số đặt theo đơn vị gốc không khớp số lượng theo đơn vị đặt', { field });
      } else if (l.unit_qty) throw invalid('Có số lượng theo đơn vị đặt nhưng thiếu đơn vị đặt', { field });
      if (perKg ? g <= 0n : u <= 0 || g !== 0n)
        throw invalid(
          perKg
            ? `Mặt hàng ${s.skuCode} tính theo cân — cần số gam đặt`
            : `Mặt hàng ${s.skuCode} tính theo đơn vị — cần số đơn vị đặt (không ghi gam)`,
          { field },
        );
      const p = list.get(s.id);
      const listPrice = p ? (perKg ? p.price_per_kg : p.price_per_unit) : null;
      const belowMin = p ? (perKg ? g < BigInt(p.min_qty_g) : u < p.min_units) : false;
      const manual = perKg ? l.price_per_kg : l.price_per_unit;
      if ((perKg ? l.price_per_unit : l.price_per_kg) != null)
        throw invalid(perKg ? 'Hàng tính theo cân — ghi giá / kg' : 'Hàng tính theo đơn vị — ghi giá / đơn vị', {
          field,
        });
      let price: number;
      if (manual != null) price = manual;
      else if (listPrice == null)
        throw invalid(`Khách chưa có giá sỉ cho mặt hàng ${s.skuCode} — nhập giá trên dòng`, { field });
      else if (belowMin)
        throw invalid(`Số đặt dưới số lượng tối thiểu của bảng giá cho mặt hàng ${s.skuCode} — nhập giá trên dòng`, {
          field,
        });
      else price = listPrice;
      return {
        skuId: s.id,
        skuCode: s.skuCode,
        skuUnitId: l.sku_unit_id ?? null,
        unitQty: l.sku_unit_id ? (l.unit_qty ?? null) : null,
        orderedG: g,
        orderedUnits: u,
        pricePerKg: perKg ? BigInt(price) : null,
        pricePerUnit: perKg ? null : BigInt(price),
        listPrice: listPrice != null && !belowMin ? BigInt(listPrice) : null,
        specNote: l.spec_note ?? null,
      };
    });
  }

  private async writeLines(orderId: string, rows: Awaited<ReturnType<WholesaleOrdersService['buildLines']>>) {
    if (!rows.length) return;
    await wholesaleWrite(() =>
      this.tx.wholesaleOrderLine.createMany({
        data: rows.map((r, i) => ({
          id: uuidv7(),
          orderId,
          lineNo: i + 1,
          skuId: r.skuId,
          skuUnitId: r.skuUnitId,
          unitQty: r.unitQty,
          orderedG: r.orderedG,
          orderedUnits: r.orderedUnits,
          pricePerKg: r.pricePerKg,
          pricePerUnit: r.pricePerUnit,
          listPrice: r.listPrice,
          specNote: r.specNote,
        })),
      }),
    );
  }

  private normalizePhone(raw: string) {
    const p = normalizeSupplierPhone(raw);
    if (!p) throw invalid('Số điện thoại người nhận không hợp lệ', { field: 'recipient_phone' });
    return p;
  }

  private checkHeader(h: HeaderInput, method: DeliveryMethod | null, party: string | null) {
    if (h.discount_bps != null && h.discount_amount != null)
      throw invalid('Chiết khấu chỉ ghi theo phần trăm hoặc theo số tiền, không cả hai', { field: 'discount_amount' });
    if (method === 'OTHER' && !party)
      throw invalid('Giao bằng bên khác — ghi tên bên giao', { field: 'delivery_party' });
  }

  /** Bản ghi cho nhật ký: không địa chỉ / số điện thoại / tên người nhận / ghi chú — chỉ tên trường đổi. */
  audited(o: OrderRow) {
    return {
      code: o.code,
      status: o.status,
      customer_id: o.customerId,
      location_id: o.locationId,
      delivery_date: isoDate(o.deliveryDate),
      delivery_method: o.deliveryMethod,
      discount_bps: o.discountBps,
      discount_amount: n(o.discountAmount),
      shipping_fee: Number(o.shippingFee),
      packing_fee: Number(o.packingFee),
      estimated_total: n(o.estimatedTotal),
      actual_subtotal: n(o.actualSubtotal),
      actual_total: n(o.actualTotal),
      paid_amount: Number(o.paidAmount),
      due_date: isoDate(o.dueDate),
      credit_override_reason: o.creditOverrideReason,
      cancel_reason: o.cancelReason,
      lines: o.lines.map((l) => ({
        sku_id: l.skuId,
        ordered_g: Number(l.orderedG),
        ordered_units: l.orderedUnits,
        price_per_kg: n(l.pricePerKg),
        price_per_unit: n(l.pricePerUnit),
        list_price: n(l.listPrice),
        actual_g: n(l.actualG),
        actual_units: l.actualUnits,
        amount: n(l.amount),
      })),
    };
  }

  private priceOverrides(o: OrderRow) {
    return o.lines
      .filter((l) => l.listPrice === null || l.listPrice !== (l.pricePerKg ?? l.pricePerUnit))
      .map((l) => ({
        line_no: l.lineNo,
        sku_id: l.skuId,
        list_price: n(l.listPrice),
        price: n(l.pricePerKg ?? l.pricePerUnit),
      }));
  }

  // ───────── ghi ─────────

  async create(b: OrderCreate) {
    // khách: FOR NO KEY UPDATE trước (CP16 §1) — chặn lưu trữ song song, đồng nhất thứ tự khóa
    const [c] = await this.tx.$queryRaw<{ archived: boolean; address_enc: Uint8Array | null }[]>`
      SELECT archived_at IS NOT NULL AS archived, address_enc FROM core.wholesale_customers
       WHERE id = ${b.customer_id}::uuid FOR NO KEY UPDATE`;
    if (!c) throw invalid('Không tìm thấy khách sỉ', { field: 'customer_id' });
    if (c.archived) throw invalid('Khách sỉ đã lưu trữ', { field: 'customer_id' });
    await this.assertLocation(b.location_id);
    const method = b.delivery_method ?? null;
    const party = b.delivery_party ?? null;
    this.checkHeader(b, method, party);
    const rows = await this.buildLines(b.customer_id, b.delivery_date ?? vnDay(), b.lines);
    const id = uuidv7();
    // không ghi địa chỉ giao ⇒ chép địa chỉ khách (mã hóa lại theo dòng đơn)
    const address =
      b.delivery_address !== undefined
        ? b.delivery_address
        : this.dec(c.address_enc, wholesaleAddressAad(b.customer_id));
    const phone = b.recipient_phone ? this.normalizePhone(b.recipient_phone) : null;
    const [code] = await nextCodes(this.tx, 'DS', 1);
    await wholesaleWrite(() =>
      this.tx.wholesaleOrder.create({
        data: {
          id,
          code: code as string,
          customerId: b.customer_id,
          locationId: b.location_id,
          deliveryDate: b.delivery_date ? new Date(b.delivery_date) : null,
          deliveryWindow: b.delivery_window ?? null,
          deliveryAddressEnc: address ? this.cipher.encrypt(address, orderAddressAad(id)) : null,
          recipientName: b.recipient_name ?? null,
          recipientPhoneEnc: phone ? this.cipher.encrypt(phone, orderPhoneAad(id)) : null,
          deliveryMethod: method,
          deliveryParty: party,
          discountBps: b.discount_bps ?? null,
          discountAmount: b.discount_amount != null ? BigInt(b.discount_amount) : null,
          shippingFee: BigInt(b.shipping_fee ?? 0),
          packingFee: BigInt(b.packing_fee ?? 0),
          note: b.note ?? null,
          createdBy: this.principal().userId,
        },
      }),
    );
    await this.writeLines(id, rows);
    const o = (await this.load(id)) as OrderRow;
    await this.ao.recordAudit({
      action: 'wholesale_order.create',
      resourceType: 'wholesale_order',
      resourceId: id,
      after: { ...this.audited(o), price_overrides: this.priceOverrides(o) },
    });
    return this.get(id);
  }

  /** Khóa khách (FOR NO KEY UPDATE) rồi đơn (FOR UPDATE); khách của đơn không đổi sau khi tạo nên đọc trước rồi khóa là an toàn. */
  async lock(id: string, version?: number) {
    const head = await this.tx.wholesaleOrder.findUnique({ where: { id }, select: { customerId: true } });
    if (!head) throw notFound('Không tìm thấy đơn sỉ');
    await this.tx
      .$queryRaw`SELECT 1 FROM core.wholesale_customers WHERE id = ${head.customerId}::uuid FOR NO KEY UPDATE`;
    const [r] = await this.tx.$queryRaw<{ version: number }[]>`
      SELECT version FROM core.wholesale_orders WHERE id = ${id}::uuid FOR UPDATE`;
    if (!r) throw notFound('Không tìm thấy đơn sỉ');
    if (version !== undefined && r.version !== version) throw versionConflict(r.version);
    return (await this.load(id)) as OrderRow;
  }

  async update(id: string, b: OrderUpdate) {
    const before = await this.lock(id, b.version);
    const draft = before.status === 'DRAFT';
    if (draft && before.customer.archivedAt) throw invalid('Khách sỉ đã lưu trữ', { field: 'customer_id' });
    if (!['DRAFT', 'CONFIRMED', 'PICKING', 'READY'].includes(before.status))
      throw new AppError('INVALID_STATE_TRANSITION', 'Đơn đã xuất — không sửa được', { status: before.status });
    const money =
      b.lines !== undefined ||
      b.location_id !== undefined ||
      b.discount_bps !== undefined ||
      b.discount_amount !== undefined ||
      b.shipping_fee !== undefined ||
      b.packing_fee !== undefined;
    if (!draft && money)
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        'Đơn đã xác nhận chỉ sửa thông tin giao và ghi chú — đổi hàng / giá / phí thì hủy và lên đơn mới',
        { status: before.status },
      );
    const method = b.delivery_method === undefined ? before.deliveryMethod : b.delivery_method;
    const party = b.delivery_party === undefined ? before.deliveryParty : b.delivery_party;
    const bps = b.discount_bps === undefined ? before.discountBps : b.discount_bps;
    const amt = b.discount_amount === undefined ? n(before.discountAmount) : b.discount_amount;
    this.checkHeader({ discount_bps: bps, discount_amount: amt }, method, party);
    if (b.location_id && b.location_id !== before.locationId) await this.assertLocation(b.location_id);
    if (b.lines) {
      const day = (b.delivery_date === undefined ? isoDate(before.deliveryDate) : b.delivery_date) ?? vnDay();
      const rows = await this.buildLines(before.customerId, day, b.lines);
      await this.tx.wholesaleOrderLine.deleteMany({ where: { orderId: id } });
      await this.writeLines(id, rows);
    }
    const phone =
      b.recipient_phone === undefined ? undefined : b.recipient_phone ? this.normalizePhone(b.recipient_phone) : null;
    await wholesaleWrite(() =>
      this.tx.wholesaleOrder.update({
        where: { id },
        data: {
          locationId: b.location_id,
          deliveryDate: b.delivery_date === undefined ? undefined : b.delivery_date ? new Date(b.delivery_date) : null,
          deliveryWindow: b.delivery_window,
          ...(b.delivery_address !== undefined
            ? {
                deliveryAddressEnc: b.delivery_address
                  ? this.cipher.encrypt(b.delivery_address, orderAddressAad(id))
                  : null,
              }
            : {}),
          recipientName: b.recipient_name,
          ...(phone !== undefined
            ? { recipientPhoneEnc: phone ? this.cipher.encrypt(phone, orderPhoneAad(id)) : null }
            : {}),
          deliveryMethod: b.delivery_method,
          deliveryParty: b.delivery_party,
          discountBps: b.discount_bps,
          discountAmount:
            b.discount_amount === undefined ? undefined : b.discount_amount === null ? null : BigInt(b.discount_amount),
          shippingFee: b.shipping_fee === undefined ? undefined : BigInt(b.shipping_fee),
          packingFee: b.packing_fee === undefined ? undefined : BigInt(b.packing_fee),
          note: b.note,
          version: { increment: 1 },
        },
      }),
    );
    const o = (await this.load(id)) as OrderRow;
    const pii = (['delivery_address', 'recipient_name', 'recipient_phone', 'note'] as const).filter(
      (k) => b[k] !== undefined,
    );
    await this.ao.recordAudit({
      action: 'wholesale_order.update',
      resourceType: 'wholesale_order',
      resourceId: id,
      before: this.audited(before),
      after: { ...this.audited(o), changed_pii: pii, ...(b.lines ? { price_overrides: this.priceOverrides(o) } : {}) },
    });
    return this.get(id);
  }

  async remove(id: string) {
    const o = await this.lock(id);
    if (o.status !== 'DRAFT')
      throw new AppError('INVALID_STATE_TRANSITION', 'Chỉ xóa được đơn tạm — đơn đã xác nhận thì hủy', {
        status: o.status,
      });
    await this.tx.wholesaleOrder.delete({ where: { id } });
    await this.ao.recordAudit({
      action: 'wholesale_order.delete',
      resourceType: 'wholesale_order',
      resourceId: id,
      before: this.audited(o),
    });
    return { id, deleted: true };
  }

  /**
   * Xác nhận (DRAFT → CONFIRMED, §9.2): chốt tiền dự kiến; vượt hạn mức / có nợ quá hạn (T15) ⇒ 422 APPROVAL_REQUIRED,
   * Master gửi lại kèm `credit_override_reason`. Thiếu tồn ở nơi xuất chỉ cảnh báo (chưa giữ tồn — CP11).
   */
  async confirm(id: string, b: { version: number; credit_override_reason?: string }) {
    const o = await this.lock(id, b.version);
    if (o.status !== 'DRAFT')
      throw new AppError('INVALID_STATE_TRANSITION', 'Chỉ xác nhận được đơn tạm', { status: o.status });
    if (o.customer.archivedAt) throw invalid('Khách sỉ đã lưu trữ', { field: 'customer_id' });
    if (!o.lines.length) throw invalid('Đơn chưa có dòng hàng', { field: 'lines' });
    const p = this.principal();
    // máy trạng thái: DRAFT → CONFIRMED chỉ Master (kể cả người được cấp riêng quyền sửa đơn sỉ)
    if (p.userType !== 'MASTER') throw new AppError('ACTION_FORBIDDEN', 'Chỉ Master được xác nhận đơn sỉ');
    const total = this.estimate(o);
    if (total > MAX_TOTAL) throw invalid('Tiền dự kiến của đơn vượt mức cho phép', { field: 'lines' });
    const credit = await this.credit(o.customerId, o.id, total);
    const reason = b.credit_override_reason;
    if (credit.needs_override && !reason)
      throw new AppError(
        'APPROVAL_REQUIRED',
        credit.over_limit
          ? 'Đơn làm khách vượt hạn mức công nợ — Master xác nhận vượt kèm lý do'
          : 'Khách đang có nợ quá hạn — Master xác nhận kèm lý do',
        { reason: 'CREDIT_LIMIT', ...credit },
      );
    if (reason && !credit.needs_override)
      throw invalid('Đơn không vượt hạn mức — không cần lý do xác nhận vượt', { field: 'credit_override_reason' });
    await wholesaleWrite(() =>
      this.tx.wholesaleOrder.update({
        where: { id },
        data: {
          status: 'CONFIRMED',
          estimatedTotal: total,
          confirmedBy: p.userId,
          ...(reason ? { creditOverrideBy: p.userId, creditOverrideReason: reason } : {}),
          version: { increment: 1 },
        },
      }),
    );
    const after = (await this.load(id)) as OrderRow;
    await this.ao.recordAudit({
      action: reason ? 'wholesale_order.confirm_credit_override' : 'wholesale_order.confirm',
      resourceType: 'wholesale_order',
      resourceId: id,
      before: this.audited(o),
      after: { ...this.audited(after), credit },
    });
    return this.wire(after, { credit, stock_shortages: await this.shortages(after) });
  }

  /** Hủy trước khi xuất (§9.5): chỉ Master, có lý do. Tiền cọc đã phân bổ thành tiền khách trả trước (DB tính lại). */
  async cancel(id: string, b: { version: number; reason: string }) {
    const o = await this.lock(id, b.version);
    if (!['DRAFT', 'CONFIRMED', 'PICKING', 'READY'].includes(o.status))
      throw new AppError('INVALID_STATE_TRANSITION', 'Đơn đã xuất — không hủy được', { status: o.status });
    const p = this.principal();
    if (p.userType !== 'MASTER') throw new AppError('ACTION_FORBIDDEN', 'Chỉ Master được hủy đơn sỉ');
    await wholesaleWrite(() =>
      this.tx.wholesaleOrder.update({
        where: { id },
        data: { status: 'CANCELLED', cancelledBy: p.userId, cancelReason: b.reason, version: { increment: 1 } },
      }),
    );
    const after = (await this.load(id)) as OrderRow;
    await this.ao.recordAudit({
      action: 'wholesale_order.cancel',
      resourceType: 'wholesale_order',
      resourceId: id,
      before: this.audited(o),
      after: this.audited(after),
    });
    return this.wire(after);
  }
}
