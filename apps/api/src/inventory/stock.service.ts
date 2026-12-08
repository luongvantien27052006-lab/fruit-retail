import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost, Transactional } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';
import type { Principal } from '../common/access';
import type { Tx } from '../common/audit-outbox.service';
import { AppError } from '../common/errors';
import type { RequestStore } from '../common/request-context';
import { ScopeService } from '../common/scope.service';
import { Prisma } from '../generated/prisma/client';
import { escapeLike } from '../catalog/catalog-rules';

export interface StockListQuery {
  location_id?: string;
  sku_id?: string;
  q?: string;
  include_zero: boolean;
  limit: number;
  after?: string;
}

interface Row {
  location_id: string;
  location_code: string;
  location_name: string;
  location_type: string;
  store_id: string | null;
  warehouse_id: string | null;
  batch_id: string;
  batch_code: string;
  batch_status: string;
  expiry_date: Date | null;
  priced: boolean;
  sku_id: string;
  sku_code: string;
  sku_name: string;
  sale_unit_type: string;
  on_hand_g: bigint;
  on_hand_units: number;
  value: bigint | null;
  blind_open: boolean;
}

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/**
 * Tồn kho theo (vị trí, lô) — CP06 lát 7, SPEC §13.2 (màn tồn kho của trang quản lý). Phạm vi theo `stock:read` (cửa hàng
 * và kho tổng của người gọi). Giá trị tồn = tổng giá vốn các phát sinh của (vị trí, lô) trừ phần đã vào chi phí
 * (`COST_EXPENSE`) — chỉ trả khi có `purchase_price:read`; lô chờ giá ⇒ null. Phân trang theo (vị trí, lô) tăng dần.
 *
 * Đếm mù: (vị trí, lô) đang nằm trên phiếu kiểm mù còn mở (tạm / chờ duyệt) ⇒ người không duyệt kiểm kê được ở vị trí đó
 * (và không phải Master) KHÔNG thấy số tồn / giá trị (`blind_count: true`, số để trống) — nếu không, người đếm đọc tồn sổ ở
 * đây rồi ghi số đếm khớp sổ, phiếu tự hoàn thành, hàng thất thoát không lộ.
 */
@Injectable()
export class StockService {
  constructor(
    @Inject(TransactionHost) private readonly txHost: Tx,
    private readonly cls: ClsService<RequestStore>,
    private readonly scope: ScopeService,
  ) {}

  private principal(): Principal {
    const p = this.cls.get('principal');
    if (!p) throw new AppError('AUTHENTICATION_REQUIRED', 'Cần đăng nhập');
    return p;
  }

  /** SQL thô cần transaction (chốt chặn ghi ngoài transaction — tx-prisma.ts); chỉ đọc */
  @Transactional()
  async list(q: StockListQuery) {
    const p = this.principal();
    const seePrice = p.permissions.has('purchase_price:read');
    const master = p.userType === 'MASTER';
    const apSt = master ? 'ALL' : await this.scope.stores('stocktake:approve');
    const apWh = master ? 'ALL' : await this.scope.warehouses('stocktake:approve');
    const seesBook = (r: Row) =>
      r.store_id
        ? apSt === 'ALL' || apSt.has(r.store_id)
        : r.warehouse_id !== null && (apWh === 'ALL' || apWh.has(r.warehouse_id));
    const st = await this.scope.stores('stock:read');
    const wh = await this.scope.warehouses('stock:read');
    const storeCond =
      st === 'ALL'
        ? Prisma.sql`l.store_id IS NOT NULL`
        : st.size
          ? Prisma.sql`l.store_id = ANY(${[...st]}::uuid[])`
          : Prisma.sql`false`;
    const whCond =
      wh === 'ALL'
        ? Prisma.sql`l.warehouse_id IS NOT NULL`
        : wh.size
          ? Prisma.sql`l.warehouse_id = ANY(${[...wh]}::uuid[])`
          : Prisma.sql`false`;
    const conds: Prisma.Sql[] = [Prisma.sql`(${storeCond} OR ${whCond})`];
    if (q.location_id) conds.push(Prisma.sql`s.location_id = ${q.location_id}::uuid`);
    if (q.sku_id) conds.push(Prisma.sql`s.sku_id = ${q.sku_id}::uuid`);
    // lô đang trên phiếu kiểm mù mở: luôn liệt kê (kể cả tồn 0) để việc ẩn / hiện dòng không lộ sổ
    const blindOpen = Prisma.sql`EXISTS (SELECT 1 FROM core.stocktake_lines tl JOIN core.stocktakes t ON t.id = tl.stocktake_id
                      WHERE tl.batch_id = s.batch_id AND t.location_id = s.location_id AND t.blind
                        AND t.status IN ('DRAFT', 'PENDING_APPROVAL'))`;
    if (!q.include_zero) conds.push(Prisma.sql`(s.on_hand_g <> 0 OR s.on_hand_units <> 0 OR ${blindOpen})`);
    if (q.q) {
      const like = `%${escapeLike(q.q)}%`;
      conds.push(Prisma.sql`(b.code ILIKE ${like} OR k.sku_code ILIKE ${like} OR k.name ILIKE ${like})`);
    }
    if (q.after) {
      const [loc, batch] = q.after.split('.');
      conds.push(Prisma.sql`(s.location_id, s.batch_id) > (${loc}::uuid, ${batch}::uuid)`);
    }
    // không có quyền xem giá ⇒ không tính giá trị (đỡ truy vấn con)
    const valueSql = seePrice
      ? Prisma.sql`(SELECT COALESCE(SUM(m.cost_amount), 0) FROM core.stock_movements m
               WHERE m.batch_id = s.batch_id AND m.location_id = s.location_id
                 AND m.movement_type <> 'COST_EXPENSE')::bigint`
      : Prisma.sql`NULL::bigint`;
    const rows = await this.txHost.tx.$queryRaw<Row[]>`
      SELECT s.location_id, l.code AS location_code, l.name AS location_name, l.type::text AS location_type,
             l.store_id, l.warehouse_id, s.batch_id, b.code AS batch_code, b.status::text AS batch_status,
             b.expiry_date, b.invoice_amount IS NOT NULL AS priced, s.sku_id, k.sku_code, k.name AS sku_name,
             k.sale_unit_type::text AS sale_unit_type, s.on_hand_g, s.on_hand_units,
             ${valueSql} AS value,
             ${blindOpen} AS blind_open
        FROM core.stock_balances s
        JOIN core.locations l ON l.id = s.location_id
        JOIN core.inventory_batches b ON b.id = s.batch_id
        JOIN core.skus k ON k.id = s.sku_id
       WHERE ${Prisma.join(conds, ' AND ')}
       ORDER BY s.location_id, s.batch_id
       LIMIT ${q.limit + 1}`;
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => {
        const hide = r.blind_open && !seesBook(r);
        return {
          location: {
            id: r.location_id,
            code: r.location_code,
            name: r.location_name,
            type: r.location_type,
            store_id: r.store_id,
            warehouse_id: r.warehouse_id,
          },
          batch: { id: r.batch_id, code: r.batch_code, status: r.batch_status, expiry_date: day(r.expiry_date) },
          sku: { id: r.sku_id, sku_code: r.sku_code, name: r.sku_name, sale_unit_type: r.sale_unit_type },
          on_hand_g: hide ? null : Number(r.on_hand_g),
          on_hand_units: hide ? null : r.on_hand_units,
          blind_count: hide,
          ...(seePrice ? { value: hide || !r.priced ? null : Number(r.value ?? 0n) } : {}),
        };
      }),
      next_after: rows.length > q.limit && last ? `${last.location_id}.${last.batch_id}` : null,
    };
  }
}
