import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';
import { v7 as uuidv7 } from 'uuid';
import type { Principal } from '../common/access';
import { AuditOutboxService, type Tx } from '../common/audit-outbox.service';
import { AppError } from '../common/errors';
import type { RequestStore } from '../common/request-context';
import { vnDay } from '../common/stock-db';
import type { Prisma } from '../generated/prisma/client';
import { invalid, isoDate, nextSerial, notFound, versionConflict, wholesaleWrite } from './wholesale-db';

/** Kiểu bán tính tiền theo cân ⇒ giá / kg; kiểu đếm ⇒ giá / đơn vị; giỏ quà / dịch vụ không bán sỉ (CP16 §1). */
export const PER_KG_TYPES = new Set(['WEIGHT', 'PIECE_BY_WEIGHT', 'PACK_VARIABLE']);
export const NOT_WHOLESALE = new Set(['BUNDLE', 'SERVICE']);

export interface PriceItemInput {
  sku_id: string;
  price_per_kg?: number | null;
  price_per_unit?: number | null;
  min_qty_g?: number;
  min_units?: number;
}
export interface PriceListCreate {
  name: string;
  note?: string | null;
  valid_from: string;
  valid_to?: string | null;
  items?: PriceItemInput[];
}
export interface PriceListUpdate {
  version: number;
  name?: string;
  note?: string | null;
  valid_from?: string;
  valid_to?: string | null;
  archived?: boolean;
  /** thay toàn bộ dòng giá (bỏ trống = giữ nguyên) */
  items?: PriceItemInput[];
}

const withItems = {
  items: {
    include: { sku: { select: { skuCode: true, name: true, saleUnitType: true } } },
    orderBy: { sku: { skuCode: 'asc' } },
  },
} satisfies Prisma.WholesalePriceListInclude;
type ListRow = Prisma.WholesalePriceListGetPayload<{ include: typeof withItems }>;

const num = (v: bigint | null) => (v === null ? null : Number(v));

/** Bảng giá sỉ theo nhóm khách (§9.6). Giá trên đơn sỉ được chép lại lúc lên đơn — đổi bảng giá không đổi đơn cũ. */
@Injectable()
export class PriceListsService {
  constructor(
    @Inject(TransactionHost) private readonly txHost: Tx,
    private readonly ao: AuditOutboxService,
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

  private wireItem(i: ListRow['items'][number]) {
    return {
      sku_id: i.skuId,
      sku_code: i.sku.skuCode,
      sku_name: i.sku.name,
      sale_unit_type: i.sku.saleUnitType,
      price_per_kg: num(i.pricePerKg),
      price_per_unit: num(i.pricePerUnit),
      min_qty_g: Number(i.minQtyG),
      min_units: i.minUnits,
    };
  }

  private wire(r: ListRow, customerCount: number) {
    return {
      id: r.id,
      code: r.code,
      name: r.name,
      note: r.note,
      valid_from: isoDate(r.validFrom),
      valid_to: isoDate(r.validTo),
      version: r.version,
      archived_at: r.archivedAt?.toISOString() ?? null,
      created_at: r.createdAt.toISOString(),
      updated_at: r.updatedAt.toISOString(),
      customer_count: customerCount,
      items: r.items.map((i) => this.wireItem(i)),
    };
  }

  private async customerCount(id: string) {
    return this.tx.wholesaleCustomer.count({ where: { priceListId: id, archivedAt: null } });
  }

  async list(q: { include_archived: boolean }) {
    const rows = await this.tx.wholesalePriceList.findMany({
      where: q.include_archived ? {} : { archivedAt: null },
      include: { _count: { select: { items: true, customers: { where: { archivedAt: null } } } } },
      orderBy: [{ archivedAt: { sort: 'asc', nulls: 'first' } }, { name: 'asc' }],
      take: 500,
    });
    return {
      items: rows.map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        valid_from: isoDate(r.validFrom),
        valid_to: isoDate(r.validTo),
        version: r.version,
        archived_at: r.archivedAt?.toISOString() ?? null,
        item_count: r._count.items,
        customer_count: r._count.customers,
      })),
    };
  }

  async get(id: string) {
    const r = await this.tx.wholesalePriceList.findUnique({ where: { id }, include: withItems });
    if (!r) throw notFound('Không tìm thấy bảng giá sỉ');
    return this.wire(r, await this.customerCount(id));
  }

  /** Kiểm dòng giá: mặt hàng có thật, chưa lưu trữ, bán sỉ được, loại giá khớp kiểu bán, không trùng. */
  private async checkItems(items: PriceItemInput[]) {
    const ids = items.map((i) => i.sku_id);
    if (new Set(ids).size !== ids.length)
      throw invalid('Một mặt hàng xuất hiện hai lần trong bảng giá', { field: 'items' });
    const skus = await this.tx.sku.findMany({
      where: { id: { in: ids } },
      select: { id: true, skuCode: true, saleUnitType: true, archivedAt: true },
    });
    const byId = new Map(skus.map((s) => [s.id, s]));
    items.forEach((i, idx) => {
      const s = byId.get(i.sku_id);
      const field = `items[${idx}]`;
      if (!s) throw invalid('Không tìm thấy mặt hàng', { field });
      if (s.archivedAt) throw invalid(`Mặt hàng ${s.skuCode} đã lưu trữ`, { field });
      if (NOT_WHOLESALE.has(s.saleUnitType))
        throw invalid(`Mặt hàng ${s.skuCode} là giỏ quà / dịch vụ — không bán sỉ theo bảng giá`, { field });
      const perKg = PER_KG_TYPES.has(s.saleUnitType);
      if (perKg ? !i.price_per_kg || i.price_per_unit : !i.price_per_unit || i.price_per_kg)
        throw invalid(
          perKg
            ? `Mặt hàng ${s.skuCode} tính theo cân — cần giá / kg (không ghi giá / đơn vị)`
            : `Mặt hàng ${s.skuCode} tính theo đơn vị — cần giá / đơn vị (không ghi giá / kg)`,
          { field },
        );
    });
  }

  private checkDates(from: string, to: string | null | undefined) {
    if (to && to < from) throw invalid('Ngày hết hiệu lực phải sau ngày bắt đầu', { field: 'valid_to' });
  }

  private async insertItems(listId: string, items: PriceItemInput[]) {
    if (!items.length) return;
    await wholesaleWrite(() =>
      this.tx.wholesalePriceItem.createMany({
        data: items.map((i) => ({
          id: uuidv7(),
          priceListId: listId,
          skuId: i.sku_id,
          pricePerKg: i.price_per_kg ? BigInt(i.price_per_kg) : null,
          pricePerUnit: i.price_per_unit ? BigInt(i.price_per_unit) : null,
          minQtyG: BigInt(i.min_qty_g ?? 0),
          minUnits: i.min_units ?? 0,
        })),
      }),
    );
  }

  private audited(r: ListRow) {
    return {
      code: r.code,
      name: r.name,
      valid_from: isoDate(r.validFrom),
      valid_to: isoDate(r.validTo),
      archived_at: r.archivedAt?.toISOString() ?? null,
      items: r.items.map((i) => ({
        sku_id: i.skuId,
        price_per_kg: num(i.pricePerKg),
        price_per_unit: num(i.pricePerUnit),
        min_qty_g: Number(i.minQtyG),
        min_units: i.minUnits,
      })),
    };
  }

  async create(b: PriceListCreate) {
    this.checkDates(b.valid_from, b.valid_to);
    const items = b.items ?? [];
    await this.checkItems(items);
    const id = uuidv7();
    const code = await nextSerial(this.tx, 'BGS');
    await wholesaleWrite(() =>
      this.tx.wholesalePriceList.create({
        data: {
          id,
          code,
          name: b.name,
          note: b.note ?? null,
          validFrom: new Date(b.valid_from),
          validTo: b.valid_to ? new Date(b.valid_to) : null,
          createdBy: this.principal().userId,
        },
      }),
    );
    await this.insertItems(id, items);
    const r = await this.tx.wholesalePriceList.findUniqueOrThrow({ where: { id }, include: withItems });
    await this.ao.recordAudit({
      action: 'wholesale_price_list.create',
      resourceType: 'wholesale_price_list',
      resourceId: id,
      after: this.audited(r),
    });
    return this.wire(r, 0);
  }

  async update(id: string, b: PriceListUpdate) {
    const locked = await this.tx.$queryRaw<{ version: number }[]>`
      SELECT version FROM core.wholesale_price_lists WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
    if (!locked[0]) throw notFound('Không tìm thấy bảng giá sỉ');
    if (locked[0].version !== b.version) throw versionConflict(locked[0].version);
    const before = await this.tx.wholesalePriceList.findUniqueOrThrow({ where: { id }, include: withItems });
    const from = b.valid_from ?? isoDate(before.validFrom) ?? '';
    const to = b.valid_to === undefined ? isoDate(before.validTo) : b.valid_to;
    this.checkDates(from, to);
    if (b.archived === true && !before.archivedAt) {
      const n = await this.customerCount(id);
      if (n > 0)
        throw invalid(`Bảng giá đang gán cho ${n} khách sỉ — đổi bảng giá của các khách đó trước khi lưu trữ`, {
          field: 'archived',
        });
    }
    if (b.items) {
      await this.checkItems(b.items);
      await this.tx.wholesalePriceItem.deleteMany({ where: { priceListId: id } });
      await this.insertItems(id, b.items);
    }
    await wholesaleWrite(() =>
      this.tx.wholesalePriceList.update({
        where: { id },
        data: {
          name: b.name,
          note: b.note,
          validFrom: b.valid_from ? new Date(b.valid_from) : undefined,
          validTo: b.valid_to === undefined ? undefined : b.valid_to ? new Date(b.valid_to) : null,
          archivedAt: b.archived === undefined ? undefined : b.archived ? (before.archivedAt ?? new Date()) : null,
          version: { increment: 1 },
        },
      }),
    );
    const r = await this.tx.wholesalePriceList.findUniqueOrThrow({ where: { id }, include: withItems });
    await this.ao.recordAudit({
      action: 'wholesale_price_list.update',
      resourceType: 'wholesale_price_list',
      resourceId: id,
      before: this.audited(before),
      after: this.audited(r),
    });
    return this.wire(r, await this.customerCount(id));
  }

  /**
   * Giá sỉ hiện hành của khách cho các mặt hàng (lát 3 — lên đơn): bảng giá của khách còn hiệu lực vào `day` (giờ Việt
   * Nam), chưa lưu trữ. Không có bảng / mặt hàng không có trong bảng ⇒ không có giá (người lên đơn nhập tay, có nhật ký).
   */
  async pricesFor(customerId: string, skuIds: string[], day = vnDay()) {
    const c = await this.tx.wholesaleCustomer.findUnique({ where: { id: customerId }, select: { priceListId: true } });
    const out = new Map<
      string,
      { price_per_kg: number | null; price_per_unit: number | null; min_qty_g: number; min_units: number }
    >();
    if (!c?.priceListId || !skuIds.length) return out;
    const d = new Date(day);
    const list = await this.tx.wholesalePriceList.findFirst({
      where: {
        id: c.priceListId,
        archivedAt: null,
        validFrom: { lte: d },
        OR: [{ validTo: null }, { validTo: { gte: d } }],
      },
      select: { id: true },
    });
    if (!list) return out;
    const items = await this.tx.wholesalePriceItem.findMany({ where: { priceListId: list.id, skuId: { in: skuIds } } });
    for (const i of items)
      out.set(i.skuId, {
        price_per_kg: num(i.pricePerKg),
        price_per_unit: num(i.pricePerUnit),
        min_qty_g: Number(i.minQtyG),
        min_units: i.minUnits,
      });
    return out;
  }
}
