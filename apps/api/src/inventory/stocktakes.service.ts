import { revalueAfterCancel } from './cost-posting';
import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';
import { v7 as uuidv7 } from 'uuid';
import { escapeLike, stockBase, type SaleUnitType } from '../catalog/catalog-rules';
import type { Principal } from '../common/access';
import { ApprovalLimitsService } from '../common/approval-limits.service';
import { AuditOutboxService, type Tx } from '../common/audit-outbox.service';
import { AppError } from '../common/errors';
import type { RequestStore } from '../common/request-context';
import { ScopeService } from '../common/scope.service';
import { nextCodes, vnDay } from '../common/stock-db';
import type { Prisma } from '../generated/prisma/client';
import { lockBatches, type MovementInput, postMovements } from './stock-ledger';
import { batchValue } from './valuation';

export interface StocktakeCreate {
  location_id: string;
  /** bỏ trống ⇒ mọi mặt hàng còn tồn ở vị trí (kiểm toàn bộ); có ⇒ kiểm xoay vòng / kiểm nhanh các mặt hàng này */
  sku_ids?: string[];
  blind?: boolean;
  note?: string | null;
}
export interface CountInput {
  counted_g?: number;
  counted_units?: number;
  explanation?: string | null;
}
export interface SpoilInput {
  qty_g?: number;
  qty_units?: number;
  reason_code: string;
  note?: string | null;
}
export interface StocktakeListQuery {
  status?: 'DRAFT' | 'PENDING_APPROVAL' | 'COMPLETED' | 'CANCELLED';
  location_id?: string;
  q?: string;
  limit: number;
  after?: string;
}
export type LineGroup = 'ALL' | 'MATCHED' | 'VARIANCE' | 'UNCOUNTED';

const MAX_LINES = 2000;
const DAY_MS = 86_400_000;
/** số tuần tối đa nhân định mức hao hụt (lâu không kiểm cũng không được "hao hụt tự nhiên" quá 4 tuần) */
const MAX_NORM_WEEKS = 4;
const WEEK_MS = BigInt(7 * DAY_MS);
const LOC = {
  select: { id: true, code: true, name: true, type: true, storeId: true, warehouseId: true, archivedAt: true },
};
const INCLUDE = {
  location: LOC,
  creator: { select: { id: true, email: true, staff: { select: { fullName: true } } } },
  lines: {
    orderBy: [{ sku: { skuCode: 'asc' } }, { batch: { receivedAt: 'asc' } }, { id: 'asc' }],
    include: {
      batch: {
        select: {
          id: true,
          code: true,
          expiryDate: true,
          receivedAt: true,
          qtyInG: true,
          qtyInUnits: true,
          invoiceAmount: true,
          landedExtraAmount: true,
        },
      },
      sku: { select: { id: true, skuCode: true, name: true, saleUnitType: true, shrinkNormBpsWeek: true } },
    },
  },
  spoilages: {
    select: { id: true, code: true, status: true, reasonCode: true, createdBy: true },
    orderBy: { code: 'asc' },
  },
} satisfies Prisma.StocktakeInclude;
type Row = Prisma.StocktakeGetPayload<{ include: typeof INCLUDE }>;
type LineRow = Row['lines'][number];
type Loc = Row['location'];

const abs = (v: bigint) => (v < 0n ? -v : v);
const num = (v: bigint | null) => (v == null ? null : Number(v));

/** chiều số lượng theo kiểu bán: hàng đếm ⇒ đơn vị; hàng cân theo quả ⇒ gam (+ số quả); hàng cân khác ⇒ gam */
function dims(t: string, g: number | undefined, u: number | undefined) {
  const base = stockBase(t as SaleUnitType);
  if (base === 'COUNT') {
    if (g) throw invalid('Hàng đếm ghi theo số đơn vị (không theo gam)', { field: 'counted_g' });
    if (u === undefined) throw invalid('Hàng đếm cần số đơn vị', { field: 'counted_units' });
    return { g: 0n, u };
  }
  if (base === 'GRAM') {
    if (u && t !== 'PIECE_BY_WEIGHT') throw invalid('Hàng cân ghi theo gam', { field: 'counted_units' });
    return { g: BigInt(g ?? 0), u: t === 'PIECE_BY_WEIGHT' ? (u ?? 0) : 0 };
  }
  throw invalid('Mặt hàng dịch vụ không có tồn kho', { field: 'sku_id' });
}

/** lệch của dòng = đếm − (sổ − hủy ngay); chưa đếm ⇒ null */
function lineVariance(
  l: Pick<LineRow, 'countedG' | 'countedUnits' | 'bookG' | 'bookUnits' | 'spoiledG' | 'spoiledUnits'>,
) {
  if (l.countedG == null || l.countedUnits == null) return null;
  return { g: l.countedG - (l.bookG - l.spoiledG), u: l.countedUnits - (l.bookUnits - l.spoiledUnits) };
}

/**
 * Kiểm kê (CP06 lát 4 — §5.7, §2.3, T20 / T21 / T28 / T30). Phiếu tạm: chụp danh sách lô còn tồn ở vị trí; đếm từng lô (quét
 * tem) hoặc theo mặt hàng (lệch phân về lô nhận sớm nhất trước); mỗi lần đếm chụp lại tồn sổ của lô ĐÚNG lúc đếm (hàng bán
 * sau đó không thành lệch). Đếm mù: người không có quyền duyệt kiểm kê không thấy tồn sổ / lệch khi phiếu còn tạm. "Hủy
 * ngay" (T30): phần hàng hỏng tách sang phiếu hủy tạm liên kết, không tính vào hao hụt.
 *
 * Gửi: tính lệch, giá trị, trong / ngoài định mức (định mức %/tuần của mặt hàng × số tuần từ lần kiểm trước, tối thiểu 1).
 * Mọi dòng trong định mức ⇒ tự hoàn thành, ghi "hao hụt tự nhiên" (T20). Có dòng ngoài định mức ⇒ bắt buộc giải trình
 * dòng đó + chờ duyệt (T21): người duyệt ≠ người tạo, có `stocktake:approve` ở vị trí, trong hạn mức STOCKTAKE_ADJUST
 * (giá trị lệch ngoài định mức so với giá trị tồn sổ). Hoàn thành ghi `STOCKTAKE_ADJ`. Hủy phiếu đã hoàn thành (Master)
 * ⇒ bút toán đảo (T28). Khóa: phiếu (FOR UPDATE) → lô (một lượt, id tăng dần) → số dư → bộ đếm mã cuối cùng.
 */
@Injectable()
export class StocktakesService {
  constructor(
    @Inject(TransactionHost) private readonly txHost: Tx,
    private readonly ao: AuditOutboxService,
    private readonly scope: ScopeService,
    private readonly limits: ApprovalLimitsService,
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
  private isMaster() {
    return this.principal().userType === 'MASTER';
  }

  // ───────────────────────────── đọc ─────────────────────────────

  async list(q: StocktakeListQuery) {
    const locW = await this.readableWhere();
    const rows = await this.tx.stocktake.findMany({
      where: {
        ...(locW ? { location: locW } : {}),
        ...(q.location_id ? { locationId: q.location_id } : {}),
        ...(q.status ? { status: q.status } : {}),
        ...(q.q ? { code: { contains: escapeLike(q.q.toUpperCase()) } } : {}),
        ...(q.after ? { id: { lt: q.after } } : {}),
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
      include: INCLUDE,
    });
    const page = rows.slice(0, q.limit);
    const items = [];
    for (const r of page) items.push(this.wire(r, await this.canSeeBook(r.location), 'ALL', false));
    return { items, next_after: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null };
  }

  async get(id: string, group: LineGroup = 'ALL') {
    const r = await this.tx.stocktake.findUnique({ where: { id }, include: INCLUDE });
    if (!r || !(await this.canRead(r.location))) throw notFound();
    return this.wire(r, await this.canSeeBook(r.location), group, true);
  }

  // ───────────────────────────── phiếu tạm ─────────────────────────────

  async create(b: StocktakeCreate) {
    const p = this.principal();
    const loc = await this.tx.location.findUnique({ where: { id: b.location_id }, ...LOC });
    if (!loc || !(await this.has('stocktake:create', loc)))
      throw invalid('Không tìm thấy vị trí trong phạm vi của bạn', { field: 'location_id' });
    if (loc.archivedAt || loc.type === 'IN_TRANSIT')
      throw invalid('Không kiểm kê vị trí đã lưu trữ hoặc vị trí "đang vận chuyển"', { field: 'location_id' });
    // tắt đếm mù = người đếm thấy tồn sổ ⇒ chỉ người duyệt / Master được chọn
    if (b.blind === false && !(await this.canSeeBook(loc)))
      throw new AppError('ACTION_FORBIDDEN', 'Chỉ người duyệt kiểm kê được tắt đếm mù', { field: 'blind' });
    await this.lockLocation(loc.id);
    const skuIds = b.sku_ids?.length ? [...new Set(b.sku_ids)] : null;
    // danh sách lô còn tồn (hoặc âm tạm) — chỉ đọc, không khóa lô (tồn sổ chụp lại lúc đếm từng dòng)
    const bal = await this.tx.stockBalance.findMany({
      where: {
        locationId: loc.id,
        ...(skuIds ? { skuId: { in: skuIds } } : {}),
        OR: [{ onHandG: { not: 0 } }, { onHandUnits: { not: 0 } }],
      },
      select: { batchId: true, skuId: true, onHandG: true, onHandUnits: true, sku: { select: { saleUnitType: true } } },
    });
    const rows = bal.filter((x) => stockBase(x.sku.saleUnitType as SaleUnitType) !== 'NONE');
    if (!rows.length) throw invalid('Vị trí không có hàng tồn để kiểm (của các mặt hàng đã chọn)');
    if (rows.length > MAX_LINES) throw invalid(`Một phiếu kiểm kê tối đa ${MAX_LINES} lô — chia theo mặt hàng`);
    await this.assertNoOverlap(
      loc.id,
      rows.map((x) => x.batchId),
    );
    const id = uuidv7();
    const [code] = await nextCodes(this.tx, 'KK', 1); // chưa giữ khóa lô nào ⇒ an toàn
    await this.tx.stocktake.create({
      data: {
        id,
        code: code as string,
        locationId: loc.id,
        blind: b.blind ?? true,
        note: b.note ?? null,
        createdBy: p.userId,
      },
    });
    await this.tx.stocktakeLine.createMany({
      data: rows.map((x) => ({
        id: uuidv7(),
        stocktakeId: id,
        batchId: x.batchId,
        skuId: x.skuId,
        bookG: x.onHandG,
        bookUnits: x.onHandUnits,
      })),
    });
    const r = await this.load(id);
    await this.audit('stocktake.create', r);
    return this.wire(r, await this.canSeeBook(r.location), 'ALL', true);
  }

  /** thêm lô vào phiếu (hàng có thật mà sổ không có ở vị trí — vd chuyển tới chưa ghi) */
  async addLine(id: string, version: number, batchId: string) {
    const r = await this.lockDraft(id, version);
    if (r.lines.some((l) => l.batchId === batchId)) throw invalid('Lô đã có trên phiếu', { field: 'batch_id' });
    if (r.lines.length >= MAX_LINES) throw invalid(`Một phiếu kiểm kê tối đa ${MAX_LINES} lô`);
    const b = await this.tx.inventoryBatch.findUnique({
      where: { id: batchId },
      select: { id: true, skuId: true, status: true, sku: { select: { saleUnitType: true } } },
    });
    if (!b || b.status === 'WRITTEN_OFF' || stockBase(b.sku.saleUnitType as SaleUnitType) === 'NONE')
      throw invalid('Không tìm thấy lô còn quản lý tồn', { field: 'batch_id' });
    // chỉ lô đã từng có ở vị trí này (có dòng số dư) — không kéo lô của cửa hàng / kho khác vào phiếu
    const c = (await this.bookOf(r.locationId, [batchId])).get(batchId);
    if (!c) throw invalid('Lô chưa từng có ở vị trí này', { field: 'batch_id' });
    await this.lockLocation(r.locationId);
    await this.assertNoOverlap(r.locationId, [batchId]);
    await this.tx.stocktakeLine.create({
      data: { id: uuidv7(), stocktakeId: id, batchId, skuId: b.skuId, bookG: c.g, bookUnits: c.u },
    });
    return this.bump(id, 'stocktake.line_add');
  }

  async removeLine(id: string, lineId: string, version: number) {
    const r = await this.lockDraft(id, version);
    const l = r.lines.find((x) => x.id === lineId);
    if (!l) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng kiểm kê');
    await this.assertMayRecount(r, [l]); // xóa rồi thêm lại = đếm lại
    if (l.spoiledG > 0n || l.spoiledUnits > 0)
      throw invalid('Dòng đã có hàng "hủy ngay" — xóa phiếu hủy tạm liên kết trước', { field: 'line_id' });
    await this.tx.fileLink.deleteMany({ where: { ownerType: 'stocktake_line', ownerId: lineId } });
    await this.tx.stocktakeLine.delete({ where: { id: lineId } });
    return this.bump(id, 'stocktake.line_remove');
  }

  /** đếm một lô (quét tem): ghi số đếm + chụp lại tồn sổ đúng lúc đếm; số đếm = hàng còn lại SAU khi đã tách "hủy ngay" */
  async count(id: string, lineId: string, version: number, c: CountInput) {
    const p = this.principal();
    const r = await this.lockDraft(id, version);
    const l = r.lines.find((x) => x.id === lineId);
    if (!l) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng kiểm kê');
    const data: Prisma.StocktakeLineUpdateInput = {};
    if (c.counted_g !== undefined || c.counted_units !== undefined) {
      await this.assertMayRecount(r, [l]);
      const cur = (await this.bookOf(r.locationId, [l.batchId])).get(l.batchId) ?? { g: 0n, u: 0 };
      const d = dims(l.sku.saleUnitType, c.counted_g, c.counted_units);
      // hàng cân theo quả chỉ cân gam (không đếm quả) ⇒ giữ số quả = sổ − hủy ngay (lệch quả 0), không xóa số quả
      if (l.sku.saleUnitType === 'PIECE_BY_WEIGHT' && c.counted_units === undefined)
        d.u = Math.max(0, cur.u - l.spoiledUnits);
      Object.assign(data, {
        countedG: d.g,
        countedUnits: d.u,
        countedBy: p.userId,
        bookG: cur.g,
        bookUnits: cur.u,
      });
    }
    if (c.explanation !== undefined) data.explanation = c.explanation?.trim() || null;
    if (!Object.keys(data).length) throw invalid('Cần số đếm hoặc giải trình');
    await this.tx.stocktakeLine.update({ where: { id: lineId }, data });
    return this.bump(id, 'stocktake.count', {
      line: lineId,
      batch: l.batch.code,
      before: { counted_g: num(l.countedG), counted_units: l.countedUnits, explanation: l.explanation },
      after: {
        counted_g: data.countedG === undefined ? num(l.countedG) : Number(data.countedG),
        counted_units: data.countedUnits === undefined ? l.countedUnits : data.countedUnits,
        explanation: data.explanation === undefined ? l.explanation : data.explanation,
      },
    });
  }

  /**
   * Đếm theo mặt hàng (không quét tem lô): tổng đếm phân về các lô của mặt hàng trên phiếu — thiếu trừ dần từ lô nhận sớm
   * nhất (§5.7 "phân về lô cũ nhất trước"), thừa cộng vào lô nhận gần nhất. Tồn sổ các lô chụp lại đúng lúc đếm.
   */
  async countSku(id: string, version: number, skuId: string, c: CountInput) {
    const p = this.principal();
    const r = await this.lockDraft(id, version);
    const ls = r.lines.filter((x) => x.skuId === skuId);
    if (!ls.length) throw invalid('Mặt hàng không có lô nào trên phiếu', { field: 'sku_id' });
    await this.assertMayRecount(r, ls);
    const t = (ls[0] as LineRow).sku.saleUnitType;
    const d = dims(t, c.counted_g, c.counted_units);
    const keepPieces = t === 'PIECE_BY_WEIGHT' && c.counted_units === undefined;
    const cur = await this.bookOf(
      r.locationId,
      ls.map((x) => x.batchId),
    );
    // lô nhận sớm nhất trước (thứ tự INCLUDE)
    const exp = ls.map((x) => {
      const b = cur.get(x.batchId) ?? { g: 0n, u: 0 };
      return { l: x, book: b, g: b.g - x.spoiledG, u: b.u - x.spoiledUnits };
    });
    const spread = (total: bigint, pick: (e: (typeof exp)[number]) => bigint): bigint[] => {
      const base = exp.map((e) => (pick(e) > 0n ? pick(e) : 0n));
      let delta = total - base.reduce((a, x) => a + x, 0n);
      if (delta > 0n) base[base.length - 1] = (base[base.length - 1] as bigint) + delta;
      for (let i = 0; delta < 0n && i < base.length; i++) {
        const take = (base[i] as bigint) < -delta ? (base[i] as bigint) : -delta;
        base[i] = (base[i] as bigint) - take;
        delta += take;
      }
      return base;
    };
    const gs = spread(d.g, (e) => e.g);
    // cân theo quả chỉ cân gam ⇒ mỗi lô giữ số quả = sổ − hủy ngay (lệch quả 0)
    const us = keepPieces ? exp.map((e) => BigInt(Math.max(0, e.u))) : spread(BigInt(d.u), (e) => BigInt(e.u));
    for (const [i, e] of exp.entries())
      await this.tx.stocktakeLine.update({
        where: { id: e.l.id },
        data: {
          countedG: gs[i] as bigint,
          countedUnits: Number(us[i]),
          countedBy: p.userId,
          bookG: e.book.g,
          bookUnits: e.book.u,
          ...(c.explanation !== undefined ? { explanation: c.explanation?.trim() || null } : {}),
        },
      });
    return this.bump(id, 'stocktake.count_sku', {
      sku: (ls[0] as LineRow).sku.skuCode,
      counted: exp.map((e, i) => ({
        line: e.l.id,
        batch: e.l.batch.code,
        before: { counted_g: num(e.l.countedG), counted_units: e.l.countedUnits },
        after: { counted_g: Number(gs[i]), counted_units: Number(us[i]) },
      })),
    });
  }

  /**
   * "Hủy ngay" khi đang kiểm (T30): tách lượng hỏng của lô sang phiếu hủy TẠM liên kết (một phiếu mỗi lý do) — lượng này
   * không tính vào hao hụt kiểm kê; phiếu hủy đi luồng duyệt của hủy hàng (lát 5) mới trừ kho.
   */
  async spoilNow(id: string, lineId: string, version: number, s: SpoilInput) {
    const p = this.principal();
    const r = await this.lockDraft(id, version);
    if (!(await this.has('spoilage:create', r.location)))
      throw new AppError('ACTION_FORBIDDEN', 'Bạn không có quyền tạo phiếu hủy hàng ở vị trí này');
    const l = r.lines.find((x) => x.id === lineId);
    if (!l) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng kiểm kê');
    const reason = await this.tx.reasonCode.findFirst({
      where: { group: 'SPOILAGE', code: s.reason_code },
      select: { code: true, requiresNote: true },
    });
    if (!reason) throw invalid('Lý do hủy không hợp lệ', { field: 'reason_code' });
    if (reason.requiresNote && !s.note?.trim()) throw invalid('Lý do này cần ghi chú', { field: 'note' });
    const d = dims(l.sku.saleUnitType, s.qty_g, s.qty_units);
    if (d.g <= 0n && d.u <= 0) throw invalid('Lượng hủy phải lớn hơn 0', { field: 'qty_g' });
    // chỉ người thấy tồn sổ mới bị chặn "vượt tồn sổ" — với người đếm mù lỗi này là câu hỏi dò tồn sổ; hủy vượt sổ của họ
    // làm dòng lệch thừa ⇒ ngoài định mức ⇒ người duyệt xem xét
    if (await this.seesBook(r)) {
      const cur = (await this.bookOf(r.locationId, [l.batchId])).get(l.batchId) ?? { g: 0n, u: 0 };
      if (l.spoiledG + d.g > (cur.g > 0n ? cur.g : 0n) || l.spoiledUnits + d.u > (cur.u > 0 ? cur.u : 0))
        throw invalid('Lượng hủy vượt tồn sổ của lô ở vị trí này', { field: 'qty_g' });
    }
    // mỗi người một phiếu hủy theo lý do (không thêm lượng vào phiếu do người khác tạo — bốn mắt của phiếu hủy)
    let log = r.spoilages.find((x) => x.status === 'DRAFT' && x.reasonCode === reason.code && x.createdBy === p.userId);
    if (!log) {
      const [code] = await nextCodes(this.tx, 'HH', 1); // bộ đếm cuối cùng (không khóa lô nào)
      const sid = uuidv7();
      await this.tx.spoilageLog.create({
        data: {
          id: sid,
          code: code as string,
          locationId: r.locationId,
          stocktakeId: id,
          reasonCode: reason.code,
          note: s.note?.trim() || null,
          createdBy: p.userId,
        },
      });
      log = { id: sid, code: code as string, status: 'DRAFT', reasonCode: reason.code, createdBy: p.userId };
    }
    const existing = await this.tx.spoilageLine.findUnique({
      where: { spoilageId_batchId: { spoilageId: log.id, batchId: l.batchId } },
    });
    if (existing)
      await this.tx.spoilageLine.update({
        where: { id: existing.id },
        data: { qtyG: existing.qtyG + d.g, qtyUnits: existing.qtyUnits + d.u },
      });
    else
      await this.tx.spoilageLine.create({
        data: { id: uuidv7(), spoilageId: log.id, batchId: l.batchId, skuId: l.skuId, qtyG: d.g, qtyUnits: d.u },
      });
    await this.tx.stocktakeLine.update({
      where: { id: lineId },
      data: { spoiledG: l.spoiledG + d.g, spoiledUnits: l.spoiledUnits + d.u },
    });
    return this.bump(id, 'stocktake.spoil_now', { spoilage: log.code, batch: l.batch.code });
  }

  /** xóa phiếu tạm (người tạo, hoặc người có quyền duyệt ở vị trí): xóa luôn phiếu hủy TẠM liên kết */
  async remove(id: string) {
    const r = await this.lockDraft(id, undefined);
    if (r.createdBy !== this.principal().userId && !(await this.canSeeBook(r.location)))
      throw new AppError('ACTION_FORBIDDEN', 'Chỉ người tạo hoặc người duyệt kiểm kê được xóa phiếu tạm');
    if (r.spoilages.some((x) => x.status !== 'DRAFT'))
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        'Phiếu có phiếu hủy liên kết đã gửi duyệt / hoàn thành — không xóa được; hoàn thành hoặc giữ phiếu kiểm',
      );
    const drafts = r.spoilages.map((x) => x.id);
    if (drafts.length) {
      const sl = await this.tx.spoilageLine.findMany({ where: { spoilageId: { in: drafts } }, select: { id: true } });
      await this.tx.fileLink.deleteMany({
        where: { ownerType: 'spoilage_line', ownerId: { in: sl.map((x) => x.id) } },
      });
      await this.tx.fileLink.deleteMany({ where: { ownerType: 'spoilage_log', ownerId: { in: drafts } } });
      await this.tx.spoilageLog.deleteMany({ where: { id: { in: drafts } } });
    }
    await this.tx.fileLink.deleteMany({
      where: { ownerType: 'stocktake_line', ownerId: { in: r.lines.map((l) => l.id) } },
    });
    await this.tx.fileLink.deleteMany({ where: { ownerType: 'stocktake', ownerId: id } });
    await this.tx.stocktake.delete({ where: { id } });
    await this.audit('stocktake.delete', r, { spoilages_deleted: r.spoilages.map((x) => x.code) });
    return { id, deleted: true };
  }

  // ───────────────────────────── gửi / duyệt / hủy ─────────────────────────────

  /**
   * Gửi: mọi dòng phải đã đếm (hoặc xóa khỏi phiếu). Tính lệch / giá trị / định mức (ghi khi phiếu còn tạm). Trong định
   * mức hết ⇒ hoàn thành luôn (T20); có dòng ngoài định mức ⇒ dòng đó phải có giải trình, phiếu chờ duyệt (T21).
   */
  async submit(id: string, version: number) {
    const p = this.principal();
    const r = await this.lockDraft(id, version);
    if (!r.lines.length) throw invalid('Phiếu chưa có dòng');
    const left = r.lines.filter((l) => l.countedG == null);
    if (left.length)
      throw invalid(`Còn ${left.length} lô chưa đếm — đếm hoặc bỏ khỏi phiếu trước khi gửi`, {
        uncounted: left.map((l) => l.batch.code),
      });
    // tuần tự hóa các lần gửi cùng vị trí: lần sau thấy phiếu vừa hoàn thành (mốc định mức mới) — phiếu → advisory
    await this.lockLocation(r.locationId);
    await this.assertNoPriorLogs(id, r.locationId);
    const since = await this.lastCountedAt(r.locationId, [...new Set(r.lines.map((l) => l.skuId))]);
    const seeBook = await this.seesBook(r);
    const now = Date.now();
    let total = 0n;
    let bookValue = 0n;
    const missing: string[] = [];
    let outValue = 0n;
    let outUnknown = false;
    let anyOut = false;
    for (const l of r.lines) {
      const v = lineVariance(l) as { g: bigint; u: number };
      const count = stockBase(l.sku.saleUnitType as SaleUnitType) === 'COUNT';
      const expected = count ? BigInt(l.bookUnits - l.spoiledUnits) : l.bookG - l.spoiledG;
      const diff = count ? BigInt(v.u) : v.g;
      // thời gian được hưởng định mức = thời gian THỰC từ lần kiểm hoàn thành trước của mặt hàng (không làm tròn lên ⇒ kiểm
      // dồn nhiều phiếu liền nhau không được thêm định mức); chưa từng kiểm ⇒ tính từ phát sinh đầu, tối thiểu 1 tuần (T20)
      const from = since.get(l.skuId);
      let elapsed = BigInt(Math.max(0, now - (from?.at.getTime() ?? now)));
      if (!from?.counted && elapsed < WEEK_MS) elapsed = WEEK_MS;
      if (elapsed > WEEK_MS * BigInt(MAX_NORM_WEEKS)) elapsed = WEEK_MS * BigInt(MAX_NORM_WEEKS);
      const norm = BigInt(l.sku.shrinkNormBpsWeek ?? 0);
      // trong định mức (§5.7) chỉ khi THIẾU: |lệch| × 10.000 ≤ tồn kỳ vọng × định mức × số tuần (tối đa 4 tuần). Lệch thừa,
      // tồn kỳ vọng âm (hủy ngay vượt sổ) hay lệch số quả của hàng cân theo quả ⇒ ngoài định mức, phải duyệt.
      const pieceOff = l.sku.saleUnitType === 'PIECE_BY_WEIGHT' && v.u !== 0;
      const within =
        !pieceOff &&
        expected >= 0n &&
        (diff === 0n || (diff < 0n && expected > 0n && -diff * 10_000n * WEEK_MS <= expected * norm * elapsed));
      const value = batchValue(l.batch, l.sku.saleUnitType, v.g, v.u);
      const bv = batchValue(
        l.batch,
        l.sku.saleUnitType,
        l.bookG - l.spoiledG > 0n ? l.bookG - l.spoiledG : 0n,
        Math.max(0, l.bookUnits - l.spoiledUnits),
      );
      total += value ?? 0n;
      bookValue += bv ?? 0n;
      if (!within) {
        anyOut = true;
        if (!l.explanation) missing.push(l.batch.code);
        if (value == null) outUnknown = true;
        else outValue += value < 0n ? -value : value;
      }
      await this.tx.stocktakeLine.update({
        where: { id: l.id },
        data: { varianceG: v.g, varianceUnits: v.u, varianceValue: value, withinNorm: within },
      });
    }
    // người đếm mù không nhận danh sách lô thiếu giải trình (lộ lô nào lệch); phiếu đi chờ duyệt, người duyệt trả về
    if (missing.length && seeBook)
      throw invalid(`Lệch ngoài định mức — bắt buộc giải trình các lô: ${missing.join(', ')}`, {
        field: 'explanation',
        batches: missing,
      });
    const allWithin = !anyOut;
    const bp = bookValue > 0n ? Number((total * 10_000n) / bookValue) : null;
    await this.tx.stocktake.update({
      where: { id },
      data: {
        varianceValue: total,
        varianceBp: bp == null ? null : Math.max(-1_000_000, Math.min(1_000_000, bp)),
        ...(allWithin ? { status: 'COMPLETED', completedBy: p.userId } : { status: 'PENDING_APPROVAL' }),
        version: { increment: 1 },
      },
    });
    if (allWithin) await this.post(id, 'NATURAL_SHRINK');
    const out = await this.load(id);
    await this.audit(allWithin ? 'stocktake.complete' : 'stocktake.submit', out, {
      variance_value: total.toString(),
      out_of_norm_value: outUnknown ? null : outValue.toString(),
      auto_approved: allWithin,
      unexplained: missing,
    });
    return this.wire(out, await this.canSeeBook(out.location), 'ALL', true);
  }

  /** Trả về phiếu tạm để đếm lại / bổ sung giải trình (người duyệt). */
  async reject(id: string, version: number, reason: string) {
    const r = await this.lockState(id, version, 'PENDING_APPROVAL');
    await this.requireApprover(r);
    await this.tx.stocktake.update({ where: { id }, data: { status: 'DRAFT', version: { increment: 1 } } });
    const out = await this.load(id);
    await this.ao.recordAudit({
      action: 'stocktake.reject',
      resourceType: 'stocktake',
      resourceId: id,
      reason,
      after: { code: out.code, status: out.status },
    });
    return this.wire(out, true, 'ALL', true);
  }

  /** Duyệt (T21): người duyệt ≠ người tạo, quyền duyệt ở vị trí, trong hạn mức điều chỉnh kiểm kê. Ghi điều chỉnh. */
  async approve(id: string, version: number) {
    const p = this.principal();
    const r = await this.lockState(id, version, 'PENDING_APPROVAL');
    await this.requireApprover(r);
    if (r.createdBy === p.userId || r.lines.some((l) => l.countedBy === p.userId))
      throw new AppError('ACTION_FORBIDDEN', 'Người duyệt phải khác người tạo phiếu và người đã đếm');
    const unexplained = r.lines.filter((l) => !l.withinNorm && !l.explanation).map((l) => l.batch.code);
    if (unexplained.length)
      throw invalid(`Còn lô ngoài định mức chưa giải trình — trả về để giải trình: ${unexplained.join(', ')}`, {
        field: 'explanation',
        batches: unexplained,
      });
    // giá lô có thể đổi giữa lúc gửi và lúc duyệt (nhập giá lô chờ giá, sửa giá, chi phí muộn) ⇒ khóa lô rồi tính lại;
    // hạn mức so theo số lớn hơn giữa lúc gửi và bây giờ (như phiếu hủy)
    const fresh = await this.freshValues(r.lines);
    let outValue = 0n;
    let unknown = false;
    let bookValue = 0n;
    for (const l of r.lines) {
      const bv = batchValue(
        l.batch,
        l.sku.saleUnitType,
        l.bookG - l.spoiledG > 0n ? l.bookG - l.spoiledG : 0n,
        Math.max(0, l.bookUnits - l.spoiledUnits),
      );
      bookValue += bv ?? 0n;
      if (l.withinNorm) continue;
      const now = fresh.get(l.id) ?? null;
      if (now == null) unknown = true;
      else {
        const a = abs(now);
        const b = abs(l.varianceValue ?? 0n);
        outValue += a > b ? a : b;
      }
    }
    // giá trị không xác định (lô chờ giá) ⇒ không so được hạn mức ⇒ chỉ vai trò không giới hạn (Master) duyệt được
    const d = await this.limits.check(p, {
      action: 'STOCKTAKE_ADJUST',
      ...(unknown ? {} : { amount: outValue }),
      base: bookValue,
    });
    if (!d.allowed)
      throw new AppError('ACTION_FORBIDDEN', 'Giá trị lệch vượt hạn mức duyệt của bạn — chuyển Master duyệt', {
        reason: d.reason,
        out_of_norm_value: unknown ? null : outValue.toString(),
      });
    // dòng hạn mức đòi mã PIN / ghi chú lúc duyệt: chưa hỗ trợ ở đây ⇒ không cho duyệt (không bỏ qua yêu cầu) — như phiếu hủy
    if (d.requiresPin || d.requiresNote)
      throw new AppError(
        'ACTION_FORBIDDEN',
        'Hạn mức của bạn đòi xác nhận mã PIN / ghi chú — chưa hỗ trợ, chuyển Master duyệt',
        { reason: 'CONFIRMATION_REQUIRED' },
      );
    await this.tx.stocktake.update({
      where: { id },
      data: { status: 'COMPLETED', approvedBy: p.userId, completedBy: p.userId, version: { increment: 1 } },
    });
    await this.post(id, 'STOCKTAKE_APPROVED');
    const out = await this.load(id);
    await this.audit('stocktake.approve', out, { out_of_norm_value: unknown ? null : outValue.toString() });
    return this.wire(out, true, 'ALL', true);
  }

  /** Hủy phiếu đã hoàn thành (T28, chỉ Master): đảo mọi điều chỉnh — tồn quay về như trước khi kiểm. */
  async cancel(id: string, version: number, reason: string) {
    const p = this.principal();
    if (!this.isMaster()) throw new AppError('ACTION_FORBIDDEN', 'Chỉ Master được hủy phiếu kiểm kê đã hoàn thành');
    const r = await this.lockState(id, version, 'COMPLETED');
    await lockBatches(
      this.tx,
      r.lines.map((l) => l.batchId),
    );
    const originals = await this.tx.stockMovement.findMany({
      where: { sourceType: 'stocktake', sourceId: id, reversalOfId: null, reversedBy: null },
      orderBy: { id: 'desc' },
    });
    await postMovements(
      this.tx,
      originals.map((m) => ({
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
        reasonCode: 'STOCKTAKE_CANCELLED',
        createdBy: p.userId,
      })),
      vnDay(),
    );
    await revalueAfterCancel(this.tx, originals, p.userId, 'STOCKTAKE_CANCELLED_REVALUE');
    await this.tx.stocktake.update({
      where: { id },
      data: { status: 'CANCELLED', cancelledBy: p.userId, cancelReason: reason, version: { increment: 1 } },
    });
    const out = await this.load(id);
    await this.ao.recordAudit({
      action: 'stocktake.cancel',
      resourceType: 'stocktake',
      resourceId: id,
      reason,
      after: { code: out.code, reversed_movements: originals.length },
    });
    return this.wire(out, true, 'ALL', true);
  }

  // ───────────────────────────── nội bộ ─────────────────────────────

  /** ghi điều chỉnh kiểm kê (lệch ≠ 0) — khóa mọi lô một lượt trước */
  /** khóa các lô của phiếu (id tăng dần) rồi tính giá trị lệch từng dòng theo giá lô hiện tại; lô chờ giá ⇒ null */
  private async freshValues(lines: LineRow[]) {
    const ids = [...new Set(lines.map((l) => l.batchId))];
    await lockBatches(this.tx, ids);
    const bs = await this.tx.inventoryBatch.findMany({
      where: { id: { in: ids } },
      select: { id: true, invoiceAmount: true, landedExtraAmount: true, qtyInG: true, qtyInUnits: true },
    });
    const by = new Map(bs.map((b) => [b.id, b]));
    return new Map(
      lines.map((l) => {
        const b = by.get(l.batchId);
        return [l.id, b ? batchValue(b, l.sku.saleUnitType, l.varianceG ?? 0n, l.varianceUnits ?? 0) : null] as const;
      }),
    );
  }

  private async post(id: string, reasonCode: string) {
    const r = await this.load(id);
    const p = this.principal();
    // ghi sổ theo giá lô lúc ghi (đọc sau khi khóa lô), không theo giá trị chốt lúc gửi — giá lô có thể đã đổi
    const fresh = await this.freshValues(r.lines);
    // lô đã bị phiếu kiểm khác điều chỉnh SAU lúc đếm dòng này ⇒ lệch của dòng đã cũ (điều chỉnh hai lần) ⇒ đếm lại
    const stale = await this.tx.$queryRaw<{ code: string }[]>`
      SELECT DISTINCT b.code FROM core.stocktake_lines l
        JOIN core.stock_movements m ON m.batch_id = l.batch_id AND m.location_id = ${r.locationId}::uuid
        JOIN core.inventory_batches b ON b.id = l.batch_id
       WHERE l.stocktake_id = ${id}::uuid AND m.movement_type = 'STOCKTAKE_ADJ'
         AND m.source_id <> ${id}::uuid AND m.created_at > l.counted_at`;
    if (stale.length)
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        `Lô đã được phiếu kiểm khác điều chỉnh sau lúc đếm — trả về và đếm lại: ${stale.map((x) => x.code).join(', ')}`,
        { batches: stale.map((x) => x.code) },
      );
    await this.assertNoPriorLogs(id, r.locationId);
    const ms: MovementInput[] = r.lines
      .filter((l) => (l.varianceG ?? 0n) !== 0n || (l.varianceUnits ?? 0) !== 0)
      .map((l) => ({
        locationId: r.locationId,
        batchId: l.batchId,
        skuId: l.skuId,
        movementType: 'STOCKTAKE_ADJ',
        qtyG: l.varianceG ?? 0n,
        qtyUnits: l.varianceUnits ?? 0,
        costAmount: fresh.get(l.id) ?? null,
        sourceType: 'stocktake',
        sourceId: id,
        sourceLineId: l.id,
        reasonCode: l.withinNorm ? 'NATURAL_SHRINK' : reasonCode,
        createdBy: p.userId,
      }));
    if (!ms.length) return;
    try {
      await postMovements(this.tx, ms, vnDay());
    } catch (e) {
      if (e instanceof AppError && e.code === 'STOCK_INSUFFICIENT')
        throw new AppError(
          'STOCK_INSUFFICIENT',
          'Tồn kho đã giảm từ lúc đếm (hàng xuất đi trong lúc chờ) — điều chỉnh làm kho âm; trả về và đếm lại',
          e.details,
        );
      throw e;
    }
  }

  /**
   * mốc tính định mức của từng MẶT HÀNG ở vị trí: lần kiểm hoàn thành gần nhất có mặt hàng này (kiểm toàn bộ hay xoay
   * vòng), nếu chưa từng ⇒ phát sinh đầu tiên của mặt hàng ở vị trí. Theo mặt hàng (không theo lô) ⇒ lô mới không được
   * hưởng định mức tích lũy từ ngày nhập; số tuần chặn tối đa MAX_NORM_WEEKS.
   */
  private async lastCountedAt(
    locationId: string,
    skuIds: string[],
  ): Promise<Map<string, { at: Date; counted: boolean }>> {
    const rows = await this.tx.$queryRaw<{ sku_id: string; counted: Date | null; first: Date | null }[]>`
      SELECT k.id AS sku_id,
             (SELECT max(s.completed_at) FROM core.stocktake_lines l JOIN core.stocktakes s ON s.id = l.stocktake_id
               WHERE s.location_id = ${locationId}::uuid AND s.status = 'COMPLETED' AND l.sku_id = k.id) AS counted,
             (SELECT min(m.created_at) FROM core.stock_movements m
               WHERE m.location_id = ${locationId}::uuid AND m.sku_id = k.id) AS first
        FROM unnest(${skuIds}::uuid[]) AS k(id)`;
    const out = new Map<string, { at: Date; counted: boolean }>();
    for (const x of rows) {
      if (x.counted) out.set(x.sku_id, { at: x.counted, counted: true });
      else if (x.first) out.set(x.sku_id, { at: x.first, counted: false });
    }
    return out;
  }

  /**
   * Phiếu hủy / dùng nội bộ (không liên kết phiếu kiểm này) lập TRƯỚC lúc đếm lô: hàng đã tách khỏi kệ ⇒ số đếm không có,
   * mà tồn sổ chụp lúc đếm vẫn còn ⇒ (1) phiếu còn mở: chặn — duyệt / xóa trước (duyệt sau khi phiếu kiểm xong sẽ trừ hai
   * lần); (2) đã duyệt SAU lúc đếm: tồn sổ chụp đã cũ ⇒ đếm lại lô. Kiểm lúc gửi và lúc ghi (dưới khóa lô).
   */
  private async assertNoPriorLogs(id: string, locationId: string) {
    const open = await this.tx.$queryRaw<{ code: string }[]>`
      SELECT DISTINCT d.code FROM core.stocktake_lines l
        JOIN (SELECT s.code, s.created_at, s.status, x.batch_id, s.stocktake_id FROM core.spoilage_logs s
                JOIN core.spoilage_lines x ON x.spoilage_id = s.id WHERE s.location_id = ${locationId}::uuid
              UNION ALL
              SELECT u.code, u.created_at, u.status, x.batch_id, NULL FROM core.internal_use_logs u
                JOIN core.internal_use_lines x ON x.internal_use_id = u.id WHERE u.location_id = ${locationId}::uuid) d
          ON d.batch_id = l.batch_id
       WHERE l.stocktake_id = ${id}::uuid AND d.status IN ('DRAFT', 'PENDING_APPROVAL')
         AND d.stocktake_id IS DISTINCT FROM ${id}::uuid AND d.created_at < l.counted_at`;
    if (open.length)
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        `Còn phiếu hủy / dùng nội bộ lập trước lúc đếm chưa xử lý (${open.map((x) => x.code).join(', ')}) — duyệt hoặc xóa trước, rồi đếm lại lô`,
        { documents: open.map((x) => x.code) },
      );
    const late = await this.tx.$queryRaw<{ code: string }[]>`
      SELECT DISTINCT b.code FROM core.stocktake_lines l
        JOIN core.stock_movements m ON m.batch_id = l.batch_id AND m.location_id = ${locationId}::uuid
        JOIN core.inventory_batches b ON b.id = l.batch_id
        LEFT JOIN core.spoilage_logs s ON m.source_type = 'spoilage' AND s.id = m.source_id
        LEFT JOIN core.internal_use_logs u ON m.source_type = 'internal_use' AND u.id = m.source_id
       WHERE l.stocktake_id = ${id}::uuid AND m.movement_type IN ('SPOILAGE', 'INTERNAL_USE') AND m.reversal_of_id IS NULL
         AND m.created_at > l.counted_at AND COALESCE(s.created_at, u.created_at) < l.counted_at
         AND s.stocktake_id IS DISTINCT FROM ${id}::uuid`;
    if (late.length)
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        `Lô vừa trừ kho bởi phiếu hủy / dùng nội bộ lập trước lúc đếm — đếm lại các lô: ${late.map((x) => x.code).join(', ')}`,
        { batches: late.map((x) => x.code) },
      );
  }

  /** khóa giao dịch theo vị trí cho tập lô của phiếu kiểm mở (chống hai phiếu cùng thêm một lô) — không khóa hàng nào */
  private async lockLocation(locationId: string) {
    await this.tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'stocktake:' + locationId}, 0))`;
  }

  /** một lô chỉ nằm trên một phiếu kiểm mở (tạm / chờ duyệt) ở mỗi vị trí — chống điều chỉnh trùng */
  private async assertNoOverlap(locationId: string, batchIds: string[]) {
    const hit = await this.tx.$queryRaw<{ st: string; b: string }[]>`
      SELECT s.code AS st, b.code AS b FROM core.stocktake_lines l
        JOIN core.stocktakes s ON s.id = l.stocktake_id JOIN core.inventory_batches b ON b.id = l.batch_id
       WHERE s.location_id = ${locationId}::uuid AND s.status IN ('DRAFT', 'PENDING_APPROVAL')
         AND l.batch_id = ANY(${batchIds}::uuid[])
       ORDER BY s.code, b.code LIMIT 20`;
    if (hit.length)
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        `Lô đang nằm trên phiếu kiểm khác chưa xong (${[...new Set(hit.map((x) => x.st))].join(', ')}) — hoàn thành hoặc xóa phiếu đó trước, hoặc chọn mặt hàng khác`,
        { stocktakes: [...new Set(hit.map((x) => x.st))], batches: hit.map((x) => x.b) },
      );
  }

  /** đếm mù: người không thấy tồn sổ không sửa số đã đếm (chặn đếm thử nhiều lần để dò tồn sổ) */
  private async assertMayRecount(r: Row, ls: LineRow[]) {
    if (ls.some((l) => l.countedG != null) && !(await this.seesBook(r)))
      throw new AppError(
        'ACTION_FORBIDDEN',
        'Đếm mù: số đã đếm chỉ người duyệt kiểm kê sửa được — nhờ người duyệt hoặc ghi giải trình',
      );
  }
  /** người xem thấy tồn sổ của phiếu: người duyệt / Master, hoặc phiếu không đếm mù */
  private async seesBook(r: Row) {
    return !r.blind || (await this.canSeeBook(r.location));
  }

  /**
   * chụp tồn sổ của lô — khóa lô FOR SHARE (id tăng dần, sau khóa phiếu) trước khi đọc: chờ giao dịch đang ghi sổ lô đó
   * (giữ FOR UPDATE, vd Master hủy phiếu kiểm khác) commit xong ⇒ không chụp số dư cũ rồi bị điều chỉnh hai lần
   */
  private async bookOf(locationId: string, batchIds: string[]) {
    await this.tx.$queryRaw`SELECT id FROM core.inventory_batches
      WHERE id = ANY(${[...batchIds].sort()}::uuid[]) ORDER BY id FOR SHARE`;
    const rows = await this.tx.stockBalance.findMany({
      where: { locationId, batchId: { in: batchIds } },
      select: { batchId: true, onHandG: true, onHandUnits: true },
    });
    return new Map(rows.map((x) => [x.batchId, { g: x.onHandG, u: x.onHandUnits }]));
  }

  private has(permission: string, loc: { storeId: string | null; warehouseId: string | null }) {
    return this.scope.hasLocation(permission, loc);
  }
  private async canRead(loc: Loc) {
    return (await this.has('stocktake:create', loc)) || (await this.has('stocktake:approve', loc));
  }
  /** thấy tồn sổ / lệch khi phiếu còn tạm (đếm mù cho người chỉ có quyền đếm) */
  private async canSeeBook(loc: Loc) {
    return this.isMaster() || (await this.has('stocktake:approve', loc));
  }
  private async requireApprover(r: Row) {
    if (!(await this.canSeeBook(r.location)))
      throw new AppError('ACTION_FORBIDDEN', 'Bạn không có quyền duyệt kiểm kê ở vị trí này');
  }

  private async readableWhere(): Promise<Prisma.LocationWhereInput | null> {
    const stores = new Set<string>();
    const whs = new Set<string>();
    let allStores = false;
    let allWhs = false;
    for (const code of ['stocktake:create', 'stocktake:approve']) {
      const st = await this.scope.stores(code);
      const wh = await this.scope.warehouses(code);
      if (st === 'ALL') allStores = true;
      else st.forEach((x) => stores.add(x));
      if (wh === 'ALL') allWhs = true;
      else wh.forEach((x) => whs.add(x));
    }
    if (allStores && allWhs) return null;
    return {
      OR: [
        allStores ? { storeId: { not: null } } : { storeId: { in: [...stores] } },
        allWhs ? { warehouseId: { not: null } } : { warehouseId: { in: [...whs] } },
      ],
    };
  }

  private async lockAny(id: string) {
    const locked = await this.tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM core.stocktakes WHERE id = ${id}::uuid FOR UPDATE`;
    if (!locked.length) throw notFound();
    const r = await this.load(id);
    if (!(await this.canRead(r.location))) throw notFound();
    return r;
  }
  private async lockState(id: string, version: number, status: Row['status']) {
    const r = await this.lockAny(id);
    if (r.status !== status)
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu không ở trạng thái phù hợp cho thao tác này', {
        status: r.status,
        expected: status,
      });
    if (r.version !== version) throw versionConflict(r.version);
    return r;
  }
  private async lockDraft(id: string, version: number | undefined) {
    const r = await this.lockAny(id);
    if (r.status !== 'DRAFT')
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu kiểm kê không còn là phiếu tạm', { status: r.status });
    if (version !== undefined && r.version !== version) throw versionConflict(r.version);
    if (!(await this.has('stocktake:create', r.location)) && !(await this.canSeeBook(r.location)))
      throw new AppError('ACTION_FORBIDDEN', 'Bạn không có quyền kiểm kê ở vị trí này');
    return r;
  }

  private async bump(id: string, action: string, extra: Record<string, unknown> = {}) {
    await this.tx.stocktake.update({ where: { id }, data: { version: { increment: 1 } } });
    const r = await this.load(id);
    await this.audit(action, r, extra);
    return this.wire(r, await this.canSeeBook(r.location), 'ALL', true);
  }
  private load(id: string): Promise<Row> {
    return this.tx.stocktake.findUniqueOrThrow({ where: { id }, include: INCLUDE });
  }
  private audit(action: string, r: Row, extra: Record<string, unknown> = {}) {
    return this.ao.recordAudit({
      action,
      resourceType: 'stocktake',
      resourceId: r.id,
      after: { code: r.code, status: r.status, version: r.version, lines: r.lines.length, ...extra },
    });
  }

  private wire(r: Row, seeBook: boolean, group: LineGroup, withLines: boolean) {
    // đếm mù: phiếu còn tạm + người xem chỉ có quyền đếm ⇒ ẩn tồn sổ, lệch, nhóm khớp / lệch
    // phiếu chờ duyệt vẫn ẩn (bị trả về thì người đếm đếm lại đã biết sổ); hoàn thành / đã hủy mới lộ
    const show = seeBook || !r.blind || r.status === 'COMPLETED' || r.status === 'CANCELLED';
    const seePrice = this.principal().permissions.has('purchase_price:read');
    const grp = (l: LineRow) => {
      const v = lineVariance(l);
      if (!v) return 'UNCOUNTED' as const;
      return v.g === 0n && v.u === 0 ? ('MATCHED' as const) : ('VARIANCE' as const);
    };
    const groups = r.lines.map(grp);
    const n = (g: string) => groups.filter((x) => x === g).length;
    const summary = show
      ? { all: r.lines.length, matched: n('MATCHED'), variance: n('VARIANCE'), uncounted: n('UNCOUNTED') }
      : { all: r.lines.length, matched: null, variance: null, uncounted: n('UNCOUNTED') };
    const lines = r.lines
      .map((l, i) => ({ l, g: groups[i] as string }))
      .filter((x) => {
        if (group === 'ALL') return true;
        if (group === 'UNCOUNTED') return x.g === 'UNCOUNTED';
        if (!show) throw invalid('Đếm mù: không lọc theo khớp / lệch khi phiếu còn tạm', { field: 'group' });
        return x.g === group;
      })
      .map(({ l, g }) => {
        const v = lineVariance(l);
        return {
          id: l.id,
          batch: {
            id: l.batch.id,
            code: l.batch.code,
            expiry_date: l.batch.expiryDate?.toISOString().slice(0, 10) ?? null,
          },
          sku: { id: l.sku.id, sku_code: l.sku.skuCode, name: l.sku.name, sale_unit_type: l.sku.saleUnitType },
          book_g: show ? Number(l.bookG) : null,
          book_units: show ? l.bookUnits : null,
          counted_g: num(l.countedG),
          counted_units: l.countedUnits,
          spoiled_g: Number(l.spoiledG),
          spoiled_units: l.spoiledUnits,
          variance_g: show && v ? Number(v.g) : null,
          variance_units: show && v ? v.u : null,
          // giá trị lệch từng dòng ÷ lượng lệch = giá nhập ⇒ chỉ người xem được giá nhập; tổng của phiếu vẫn cho người thấy sổ (§21.3.3)
          variance_value: show && seePrice ? num(l.varianceValue) : null,
          within_norm: show ? l.withinNorm : null,
          explanation: l.explanation,
          counted_at: l.countedAt,
          group: show ? g : g === 'UNCOUNTED' ? 'UNCOUNTED' : 'COUNTED',
        };
      });
    return {
      id: r.id,
      code: r.code,
      status: r.status,
      version: r.version,
      location: {
        id: r.location.id,
        code: r.location.code,
        name: r.location.name,
        store_id: r.location.storeId,
        warehouse_id: r.location.warehouseId,
      },
      blind: r.blind,
      can_see_book: show,
      note: r.note,
      variance_value: show ? num(r.varianceValue) : null,
      variance_bp: show ? r.varianceBp : null,
      created_by: { id: r.creator.id, name: r.creator.staff?.fullName ?? r.creator.email },
      created_at: r.createdAt,
      submitted_at: r.submittedAt,
      approved_by: r.approvedBy,
      completed_at: r.completedAt,
      cancelled_at: r.cancelledAt,
      cancel_reason: r.cancelReason,
      summary,
      spoilages: r.spoilages.map((x) => ({ id: x.id, code: x.code, status: x.status })),
      ...(withLines ? { lines } : {}),
    };
  }
}

const notFound = () => new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy phiếu kiểm kê');
const invalid = (message: string, details: Record<string, unknown> = {}) =>
  new AppError('INVALID_REQUEST', message, details);
const versionConflict = (current: number) =>
  new AppError('VERSION_CONFLICT', 'Phiếu vừa được người khác sửa — tải lại rồi thử lại', {
    reason: 'VERSION',
    current_version: current,
  });
