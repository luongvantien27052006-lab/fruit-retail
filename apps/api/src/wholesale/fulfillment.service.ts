import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost, Transactional } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';
import { v7 as uuidv7 } from 'uuid';
import type { Principal } from '../common/access';
import { AuditOutboxService, type Tx } from '../common/audit-outbox.service';
import { AppError } from '../common/errors';
import type { RequestStore } from '../common/request-context';
import { ScopeService } from '../common/scope.service';
import { vnDay } from '../common/stock-db';
import { lockBatches, type MovementInput, postMovements, suggestFefo, usableFor } from '../inventory/stock-ledger';
import { batchValue } from '../inventory/valuation';
import { type OrderRow, WholesaleOrdersService } from './orders.service';
import { PER_KG_TYPES } from './price-lists.service';
import { invalid, isoDate, notFound, wholesaleWrite } from './wholesale-db';

export interface PickInput {
  batch_id: string;
  qty_g?: number;
  qty_units?: number;
}

const QUEUE = ['CONFIRMED', 'PICKING', 'READY', 'DELIVERING'] as const;
const day10 = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/**
 * Soạn + xuất + giao đơn sỉ (CP16 lát 4, §9.3–§9.4). Bắt đầu soạn → cân từng dòng theo lô (gợi ý lô theo hạn dùng) → soạn
 * xong (tiền theo cân thực — T14, DB kiểm lại) → xuất (trừ kho `SALE_WHOLESALE` theo đúng lô đã cân; khách tự lấy ⇒ giao
 * xong luôn) → giao xong (DB tự ghi phát sinh công nợ) hoặc giao thất bại (đảo phát sinh xuất, về "soạn xong", lý do ở
 * nhật ký). Quyền: `wholesale:fulfill` trong phạm vi nơi xuất (Master: mọi nơi).
 * Thứ tự khóa: khách → đơn → lô (một lượt, id tăng dần) → số dư (trigger) — CP16 §1.
 */
@Injectable()
export class WholesaleFulfillmentService {
  constructor(
    @Inject(TransactionHost) private readonly txHost: Tx,
    private readonly ao: AuditOutboxService,
    private readonly cls: ClsService<RequestStore>,
    private readonly scope: ScopeService,
    private readonly orders: WholesaleOrdersService,
  ) {}

  private get tx() {
    return this.txHost.tx;
  }

  private principal(): Principal {
    const p = this.cls.get('principal');
    if (!p) throw new AppError('AUTHENTICATION_REQUIRED', 'Cần đăng nhập');
    return p;
  }

  private async assertScope(o: { location: { storeId: string | null; warehouseId: string | null } }) {
    if (!(await this.scope.hasLocation('wholesale:fulfill', o.location))) throw notFound('Không tìm thấy đơn sỉ');
  }

  /** khóa (khách → đơn), kiểm phạm vi + trạng thái */
  private async lockState(id: string, version: number, ...states: OrderRow['status'][]) {
    // phạm vi kiểm TRƯỚC khi khóa — người ngoài phạm vi không giữ được khóa khách / đơn (nơi xuất không đổi sau đơn tạm)
    const head = await this.tx.wholesaleOrder.findUnique({
      where: { id },
      select: { location: { select: { storeId: true, warehouseId: true } } },
    });
    if (!head) throw notFound('Không tìm thấy đơn sỉ');
    await this.assertScope(head);
    const o = await this.orders.lock(id);
    if (o.version !== version)
      throw new AppError('VERSION_CONFLICT', 'Đơn vừa được người khác sửa — tải lại rồi thử lại', {
        reason: 'VERSION',
        current_version: o.version,
      });
    if (!states.includes(o.status))
      throw new AppError('INVALID_STATE_TRANSITION', 'Đơn không ở bước cho phép thao tác này', { status: o.status });
    return o;
  }

  private async picksOf(orderId: string) {
    return this.tx.wholesaleOrderPick.findMany({
      where: { orderId },
      include: {
        batch: {
          select: {
            code: true,
            status: true,
            expiryDate: true,
            stopSellAppDate: true,
            invoiceAmount: true,
            landedExtraAmount: true,
            qtyInG: true,
            qtyInUnits: true,
          },
        },
      },
      orderBy: [{ lineId: 'asc' }, { batchId: 'asc' }],
    });
  }

  private async sheet(o: OrderRow, extra: Record<string, unknown> = {}) {
    const picks = await this.picksOf(o.id);
    const base = this.orders.wire(o);
    return {
      ...base,
      lines: base.lines.map((l) => ({
        ...l,
        picks: picks
          .filter((p) => p.lineId === l.id)
          .map((p) => ({
            batch_id: p.batchId,
            batch_code: p.batch.code,
            expiry_date: isoDate(p.batch.expiryDate),
            qty_g: Number(p.qtyG),
            qty_units: p.qtyUnits,
            weighed_at: p.weighedAt.toISOString(),
          })),
      })),
      ...extra,
    };
  }

  private async after(id: string, action: string, before: OrderRow, more: Record<string, unknown> = {}) {
    const o = (await this.orders.load(id)) as OrderRow;
    await this.ao.recordAudit({
      action,
      resourceType: 'wholesale_order',
      resourceId: id,
      before: this.orders.audited(before),
      after: { ...this.orders.audited(o), ...more },
    });
    return this.sheet(o);
  }

  // ───────── đọc ─────────

  /** Hàng đợi soạn / giao ở các nơi xuất trong phạm vi (đã xác nhận → đang giao), ngày giao sớm trước. */
  async queue(q: { location_id?: string; status?: (typeof QUEUE)[number] }) {
    const stores = await this.scope.stores('wholesale:fulfill');
    const whs = await this.scope.warehouses('wholesale:fulfill');
    const rows = await this.tx.wholesaleOrder.findMany({
      where: {
        status: q.status ? q.status : { in: [...QUEUE] },
        ...(q.location_id ? { locationId: q.location_id } : {}),
        ...(stores === 'ALL' && whs === 'ALL'
          ? {}
          : {
              location: {
                OR: [
                  ...(stores === 'ALL' ? [{ storeId: { not: null } }] : [{ storeId: { in: [...stores] } }]),
                  ...(whs === 'ALL' ? [{ warehouseId: { not: null } }] : [{ warehouseId: { in: [...whs] } }]),
                ],
              },
            }),
      },
      include: {
        customer: { select: { id: true, code: true, name: true } },
        location: { select: { id: true, code: true, name: true } },
        _count: { select: { lines: true } },
      },
      orderBy: [{ deliveryDate: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
      take: 500,
    });
    return {
      items: rows.map((o) => ({
        id: o.id,
        code: o.code,
        status: o.status,
        customer: o.customer,
        location: o.location,
        delivery_date: isoDate(o.deliveryDate),
        delivery_window: o.deliveryWindow,
        delivery_method: o.deliveryMethod,
        line_count: o._count.lines,
        version: o.version,
      })),
    };
  }

  /** Phiếu soạn: dòng + lô đã cân + gợi ý lô theo hạn dùng cho phần còn thiếu (chỉ đọc, không khóa). */
  /** SQL thô (gợi ý lô) cần transaction — chốt chặn ghi ngoài transaction (tx-prisma.ts); chỉ đọc */
  @Transactional()
  async pickSheet(id: string) {
    const o = await this.orders.load(id);
    if (!o) throw notFound('Không tìm thấy đơn sỉ');
    await this.assertScope(o);
    // người soạn / giao chỉ thấy đơn trong khâu soạn → giao (đơn tạm / đã hủy / đã giao xong: không, kể cả thông tin người nhận)
    if (!(QUEUE as readonly string[]).includes(o.status)) throw notFound('Không tìm thấy đơn sỉ');
    const suggestions: Record<string, unknown>[] = [];
    if (o.status === 'CONFIRMED' || o.status === 'PICKING') {
      const day = isoDate(o.deliveryDate) ?? vnDay();
      for (const l of o.lines) {
        if (l.actualG !== null) continue;
        try {
          const picks = await suggestFefo(
            this.tx,
            {
              locationId: o.locationId,
              skuId: l.skuId,
              qtyG: l.orderedG,
              qtyUnits: l.orderedUnits,
              purpose: 'SALE_WHOLESALE',
            },
            day,
          );
          suggestions.push({
            line_id: l.id,
            enough: true,
            batches: picks.map((p) => ({
              batch_id: p.batchId,
              batch_code: p.batchCode,
              qty_g: Number(p.qtyG),
              qty_units: p.qtyUnits,
            })),
          });
        } catch (e) {
          if (!(e instanceof AppError) || e.code !== 'STOCK_INSUFFICIENT') throw e;
          suggestions.push({ line_id: l.id, enough: false, batches: [] });
        }
      }
    }
    return this.sheet(o, { suggestions });
  }

  // ───────── soạn ─────────

  async startPicking(id: string, version: number) {
    const o = await this.lockState(id, version, 'CONFIRMED');
    const p = this.principal();
    await wholesaleWrite(() =>
      this.tx.wholesaleOrder.update({
        where: { id },
        data: { status: 'PICKING', pickingBy: p.userId, version: { increment: 1 } },
      }),
    );
    return this.after(id, 'wholesale_order.start_picking', o);
  }

  /**
   * Cân một dòng: thay toàn bộ lô soạn của dòng; số thực = Σ lô, thành tiền theo giá chốt × cân thực (T14). Danh sách rỗng
   * = dòng không có hàng (số thực 0, thành tiền 0). Tồn được kiểm thật lúc xuất (khóa lô); ở đây kiểm sơ bộ không khóa.
   */
  async setPicks(id: string, lineId: string, version: number, picks: PickInput[]) {
    const o = await this.lockState(id, version, 'PICKING');
    const line = o.lines.find((l) => l.id === lineId);
    if (!line) throw notFound('Không tìm thấy dòng hàng của đơn');
    const perKg = PER_KG_TYPES.has(line.sku.saleUnitType);
    const ids = picks.map((x) => x.batch_id);
    if (new Set(ids).size !== ids.length) throw invalid('Một lô xuất hiện hai lần trên dòng', { field: 'picks' });
    const batches = new Map(
      (
        await this.tx.inventoryBatch.findMany({
          where: { id: { in: ids } },
          select: { id: true, code: true, skuId: true, status: true, expiryDate: true, stopSellAppDate: true },
        })
      ).map((b) => [b.id, b]),
    );
    // khóa lô (id tăng dần, sau khách → đơn) trước khi đọc tồn + phần giữ: hai đơn cân song song cùng lô không cùng lọt
    await lockBatches(this.tx, ids);
    const bal = await this.balances(o.locationId, ids);
    // lượng các dòng khác của đơn đã cân trên cùng lô
    const others = await this.tx.wholesaleOrderPick.groupBy({
      by: ['batchId'],
      where: { orderId: id, lineId: { not: lineId }, batchId: { in: ids } },
      _sum: { qtyG: true, qtyUnits: true },
    });
    // + lô đã cân cho đơn sỉ KHÁC đang soạn / soạn xong ở cùng nơi xuất (chưa trừ kho) — giữ mềm, tránh hai đơn cùng
    // "giữ" một phần tồn rồi đơn sau kẹt lúc xuất
    const held = await this.tx.wholesaleOrderPick.groupBy({
      by: ['batchId'],
      where: {
        orderId: { not: id },
        batchId: { in: ids },
        order: { locationId: o.locationId, status: { in: ['PICKING', 'READY'] } },
      },
      _sum: { qtyG: true, qtyUnits: true },
    });
    const used = new Map<string, { g: bigint; u: number }>();
    for (const x of [...others, ...held]) {
      const d = used.get(x.batchId) ?? { g: 0n, u: 0 };
      used.set(x.batchId, { g: d.g + (x._sum.qtyG ?? 0n), u: d.u + (x._sum.qtyUnits ?? 0) });
    }
    const day = isoDate(o.deliveryDate) ?? vnDay();
    let g = 0n;
    let u = 0;
    picks.forEach((x, i) => {
      const field = `picks[${i}]`;
      const b = batches.get(x.batch_id);
      if (!b || b.skuId !== line.skuId) throw invalid('Lô không thuộc mặt hàng của dòng', { field });
      if (
        !usableFor(
          { status: b.status, expiryDate: day10(b.expiryDate), stopSellAppDate: day10(b.stopSellAppDate) },
          'SALE_WHOLESALE',
          day,
        )
      )
        throw invalid(`Lô ${b.code} đã hết hạn dùng, ngừng bán cho đơn sỉ hoặc không còn bán`, { field });
      const qg = BigInt(x.qty_g ?? 0);
      const qu = x.qty_units ?? 0;
      if (perKg ? qg <= 0n || (qu > 0 && line.sku.saleUnitType !== 'PIECE_BY_WEIGHT') : qu <= 0 || qg !== 0n)
        throw invalid(
          perKg ? 'Hàng tính theo cân — ghi số gam cân được' : 'Hàng tính theo đơn vị — ghi số đơn vị (không ghi gam)',
          {
            field,
          },
        );
      const have = bal.get(x.batch_id) ?? { g: 0n, u: 0 };
      const d = used.get(x.batch_id) ?? { g: 0n, u: 0 };
      if (have.g - d.g < qg || have.u - d.u < qu)
        throw new AppError('STOCK_INSUFFICIENT', `Lô ${b.code} không đủ tồn (kể cả phần đã cân cho đơn khác)`, {
          batch: b.code,
          field,
        });
      // hàng cân theo quả: lấy hết gam còn lại của lô thì phải ghi hết số quả còn lại (không để "quả không gam")
      if (line.sku.saleUnitType === 'PIECE_BY_WEIGHT' && have.g - d.g === qg && have.u - d.u > qu)
        throw invalid(`Lô ${b.code} lấy hết số gam — ghi đủ ${have.u - d.u} quả còn lại`, { field });
      g += qg;
      u += qu;
    });
    const p = this.principal();
    await this.tx.wholesaleOrderPick.deleteMany({ where: { lineId } });
    if (picks.length)
      await wholesaleWrite(() =>
        this.tx.wholesaleOrderPick.createMany({
          data: picks.map((x) => ({
            id: uuidv7(),
            orderId: id,
            lineId,
            batchId: x.batch_id,
            qtyG: BigInt(x.qty_g ?? 0),
            qtyUnits: x.qty_units ?? 0,
            weighedBy: p.userId,
          })),
        }),
      );
    const amount = perKg ? ((line.pricePerKg as bigint) * g + 500n) / 1000n : (line.pricePerUnit as bigint) * BigInt(u);
    await wholesaleWrite(() =>
      this.tx.wholesaleOrderLine.update({ where: { id: lineId }, data: { actualG: g, actualUnits: u, amount } }),
    );
    await this.tx.wholesaleOrder.update({ where: { id }, data: { version: { increment: 1 } } });
    return this.after(id, 'wholesale_order.weigh_line', o, {
      line_id: lineId,
      picks: picks.map((x) => ({ batch_id: x.batch_id, qty_g: x.qty_g ?? 0, qty_units: x.qty_units ?? 0 })),
    });
  }

  /** Soạn xong: tiền thực = Σ thành tiền dòng − chiết khấu + phí (T14); DB kiểm lại mọi dòng đã cân và khớp lô. */
  async ready(id: string, version: number) {
    const o = await this.lockState(id, version, 'PICKING');
    const unweighed = o.lines.filter((l) => l.actualG === null);
    if (unweighed.length)
      throw invalid(`Còn ${unweighed.length} dòng chưa cân`, { lines: unweighed.map((l) => l.lineNo) });
    if (o.lines.every((l) => l.actualG === 0n && l.actualUnits === 0))
      throw invalid('Đơn không có hàng nào được cân — hủy đơn thay vì soạn xong', { field: 'lines' });
    const sub = o.lines.reduce((s, l) => s + (l.amount ?? 0n), 0n);
    const disc = o.discountAmount ?? (sub * BigInt(o.discountBps ?? 0) + 5000n) / 10000n;
    const total = (sub - disc > 0n ? sub - disc : 0n) + o.shippingFee + o.packingFee;
    const p = this.principal();
    await wholesaleWrite(() =>
      this.tx.wholesaleOrder.update({
        where: { id },
        data: {
          status: 'READY',
          readyBy: p.userId,
          actualSubtotal: sub,
          actualTotal: total,
          version: { increment: 1 },
        },
      }),
    );
    return this.after(id, 'wholesale_order.ready', o);
  }

  /**
   * Soạn lại (soạn xong → đang soạn): lô hết hạn / ngừng bán / thiếu tồn trước khi xuất, hoặc hàng hỏng sau giao thất bại.
   * Xóa tiền thực (chốt lại khi soạn xong — T14); lô đã cân giữ nguyên để sửa từng dòng. Chưa trừ kho ở bước này.
   */
  async repick(id: string, b: { version: number; reason: string }) {
    const o = await this.lockState(id, b.version, 'READY');
    await wholesaleWrite(() =>
      this.tx.wholesaleOrder.update({
        where: { id },
        data: { status: 'PICKING', readyBy: null, actualSubtotal: null, actualTotal: null, version: { increment: 1 } },
      }),
    );
    return this.after(id, 'wholesale_order.repick', o, { reason: b.reason });
  }

  // ───────── xuất + giao ─────────

  private async balances(locationId: string, batchIds: string[]) {
    const rows = await this.tx.stockBalance.findMany({
      where: { locationId, batchId: { in: batchIds } },
      select: { batchId: true, onHandG: true, onHandUnits: true },
    });
    return new Map(rows.map((x) => [x.batchId, { g: x.onHandG, u: x.onHandUnits }]));
  }

  /**
   * Trừ kho theo đúng lô đã cân (khóa lô một lượt, đọc lại tồn sau khóa, kiểm còn bán được hôm nay). Mỗi lần xuất một mã
   * dòng nguồn mới (`source_line_id`) — giao thất bại đảo phát sinh rồi xuất lại không đụng chỉ mục "ghi một lần".
   */
  private async deduct(o: OrderRow) {
    const ids = [...new Set((await this.picksOf(o.id)).map((x) => x.batchId))];
    await lockBatches(this.tx, ids);
    // đọc lại SAU khóa: trạng thái / hạn dùng / giá lô có thể vừa đổi (nhập giá, loại bỏ lô) — giá vốn phải theo giá mới
    const picks = await this.picksOf(o.id);
    const bal = await this.balances(o.locationId, ids);
    const day = vnDay();
    const need = new Map<string, { g: bigint; u: number; code: string; pieces: boolean }>();
    const typeOf = new Map(o.lines.map((l) => [l.id, l.sku.saleUnitType]));
    for (const x of picks) {
      if (
        !usableFor(
          {
            status: x.batch.status,
            expiryDate: day10(x.batch.expiryDate),
            stopSellAppDate: day10(x.batch.stopSellAppDate),
          },
          'SALE_WHOLESALE',
          day,
        )
      )
        throw new AppError(
          'INVALID_STATE_TRANSITION',
          `Lô ${x.batch.code} đã hết hạn dùng hoặc ngừng bán — soạn lại đơn rồi cân lại dòng`,
          {
            batch: x.batch.code,
          },
        );
      const n = need.get(x.batchId) ?? {
        g: 0n,
        u: 0,
        code: x.batch.code,
        pieces: typeOf.get(x.lineId) === 'PIECE_BY_WEIGHT',
      };
      n.g += x.qtyG;
      n.u += x.qtyUnits;
      need.set(x.batchId, n);
    }
    for (const [b, n] of need) {
      const have = bal.get(b) ?? { g: 0n, u: 0 };
      if (have.g < n.g || have.u < n.u)
        throw new AppError(
          'STOCK_INSUFFICIENT',
          `Lô ${n.code} không đủ tồn ở nơi xuất — soạn lại đơn rồi cân lại dòng`,
          {
            batch: n.code,
          },
        );
      // hàng cân theo quả: không để lô còn quả mà hết gam
      if (have.g === n.g && have.u > n.u && n.pieces)
        throw new AppError(
          'INVALID_STATE_TRANSITION',
          `Lô ${n.code} sẽ còn quả mà hết gam — soạn lại đơn, ghi đủ số quả`,
          {
            batch: n.code,
          },
        );
    }
    const p = this.principal();
    const skuOf = new Map(o.lines.map((l) => [l.id, l]));
    const ms: MovementInput[] = picks.map((x) => {
      const l = skuOf.get(x.lineId) as OrderRow['lines'][number];
      const v = batchValue(x.batch, l.sku.saleUnitType, x.qtyG, x.qtyUnits);
      return {
        locationId: o.locationId,
        batchId: x.batchId,
        skuId: l.skuId,
        movementType: 'SALE_WHOLESALE',
        qtyG: -x.qtyG,
        qtyUnits: -x.qtyUnits,
        costAmount: v == null ? null : -v,
        sourceType: 'wholesale_order',
        sourceId: o.id,
        sourceLineId: uuidv7(),
        createdBy: p.userId,
      };
    });
    if (ms.length) await postMovements(this.tx, ms, day);
    return ms.length;
  }

  /** Xuất giao (soạn xong → đang giao): shipper nhà hoặc bên giao khác; khách tự lấy dùng `deliver` thẳng. */
  async dispatch(
    id: string,
    b: { version: number; delivery_method: 'INTERNAL_SHIPPER' | 'OTHER'; delivery_party?: string | null },
  ) {
    const o = await this.lockState(id, b.version, 'READY');
    const party = b.delivery_party ?? (b.delivery_method === o.deliveryMethod ? o.deliveryParty : null);
    if (b.delivery_method === 'OTHER' && !party)
      throw invalid('Giao bằng bên khác — ghi tên bên giao', { field: 'delivery_party' });
    await this.deduct(o);
    const p = this.principal();
    await wholesaleWrite(() =>
      this.tx.wholesaleOrder.update({
        where: { id },
        data: {
          status: 'DELIVERING',
          dispatchedBy: p.userId,
          deliveryMethod: b.delivery_method,
          deliveryParty: b.delivery_method === 'OTHER' ? party : null,
          version: { increment: 1 },
        },
      }),
    );
    return this.after(id, 'wholesale_order.dispatch', o);
  }

  /**
   * Giao xong: từ "đang giao", hoặc từ "soạn xong" khi khách tự lấy (trừ kho ngay lúc đó). DB tự ghi phát sinh công nợ =
   * tiền thực và đặt hạn trả theo kỳ thanh toán của khách; tiền cọc đã ghi tự phân bổ.
   */
  async deliver(id: string, b: { version: number; self_pickup?: boolean }) {
    const o = await this.lockState(id, b.version, 'READY', 'DELIVERING');
    const p = this.principal();
    if (o.status === 'READY') {
      if (!b.self_pickup)
        throw new AppError('INVALID_STATE_TRANSITION', 'Đơn chưa xuất giao — chỉ giao xong ngay khi khách tự lấy', {
          status: o.status,
        });
      await this.deduct(o);
    } else if (b.self_pickup) throw invalid('Đơn đang giao — không đánh dấu khách tự lấy', { field: 'self_pickup' });
    await wholesaleWrite(() =>
      this.tx.wholesaleOrder.update({
        where: { id },
        data: {
          status: 'DELIVERED',
          deliveredBy: p.userId,
          ...(o.status === 'READY'
            ? { dispatchedBy: p.userId, deliveryMethod: 'SELF_PICKUP' as const, deliveryParty: null }
            : {}),
          version: { increment: 1 },
        },
      }),
    );
    return this.after(id, 'wholesale_order.deliver', o);
  }

  /** Giao thất bại: đang giao → soạn xong; đảo phát sinh xuất (hàng về lại nơi xuất); lý do ghi nhật ký. */
  async deliveryFailed(id: string, b: { version: number; reason: string }) {
    const o = await this.lockState(id, b.version, 'DELIVERING');
    const open = await this.tx.$queryRaw<{ id: string; batch_id: string }[]>`
      SELECT m.id, m.batch_id FROM core.stock_movements m
       WHERE m.source_type = 'wholesale_order' AND m.source_id = ${id}::uuid AND m.movement_type = 'SALE_WHOLESALE'
         AND m.reversal_of_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM core.stock_movements r WHERE r.reversal_of_id = m.id)`;
    await lockBatches(
      this.tx,
      open.map((x) => x.batch_id),
    );
    const orig = await this.tx.stockMovement.findMany({ where: { id: { in: open.map((x) => x.id) } } });
    const p = this.principal();
    if (orig.length)
      await postMovements(
        this.tx,
        orig.map((m) => ({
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
          reasonCode: 'DELIVERY_FAILED',
          createdBy: p.userId,
        })),
      );
    await wholesaleWrite(() =>
      this.tx.wholesaleOrder.update({
        where: { id },
        data: { status: 'READY', dispatchedBy: null, version: { increment: 1 } },
      }),
    );
    return this.after(id, 'wholesale_order.delivery_failed', o, { reason: b.reason, reversed_movements: orig.length });
  }
}
