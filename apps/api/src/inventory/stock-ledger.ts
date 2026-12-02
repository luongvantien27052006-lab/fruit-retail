import { v7 as uuidv7 } from 'uuid';
import { stockBase, type SaleUnitType } from '../catalog/catalog-rules';
import { AppError } from '../common/errors';
import type { Prisma } from '../generated/prisma/client';
import { stockWrite, vnDay } from '../common/stock-db';

/**
 * Lõi trừ kho theo lô (CP06 lát 2 — SPEC §5.1, §5.5, §21.3.7; ADR-005; ERD §6.2).
 *
 * Bất biến khóa:
 * 1. MỌI giao dịch ghi phát sinh của một lô (tăng hay giảm) khóa dòng lô (`inventory_batches … FOR UPDATE`) TRƯỚC khi đọc
 *    số dư / ghi phát sinh — `postMovements` tự khóa lại (khóa lại lô đã giữ không phải chờ) để không bên gọi nào quên.
 * 2. Một transaction khóa TẤT CẢ các lô nó cần trong MỘT lần, id tăng dần (`pickFefoMany` gom mọi dòng của chứng từ) ⇒
 *    hai chứng từ nhiều mặt hàng không thể khóa chéo (review lát 2: đơn A→B gặp đơn B→A ⇒ kẹt khóa).
 * 3. Sau khóa đọc lại số dư (READ COMMITTED: mỗi câu một ảnh chụp mới) ⇒ hai giao dịch trừ cùng lô không trừ quá.
 * 4. Phát sinh chèn theo (vị trí, lô) tăng dần — trigger số dư khóa đúng thứ tự đó; trạng thái hết hàng cập nhật khi đang
 *    giữ khóa lô.
 * Lô xuất hiện ở vị trí SAU lúc đọc ứng viên (vd hàng điều chuyển vừa tới) không được xét trong lần chọn này — chấp nhận
 * (chỉ làm lần chọn này ít hàng hơn; khóa thêm lô có id nhỏ hơn sau đó sẽ phá thứ tự khóa).
 */
export interface LedgerDb {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  stockMovement: { create(args: { data: Prisma.StockMovementUncheckedCreateInput }): Promise<unknown> };
}

/**
 * Mục đích trừ kho ⇒ bộ lọc lô:
 * - bán tại quầy / điều chuyển: bỏ lô quá hạn dùng (vẫn bán được ĐÚNG ngày hạn dùng);
 * - bán qua app / đơn sỉ: bỏ thêm lô từ ngày ngừng bán qua app trở đi (mốc là ngày BẮT ĐẦU ngừng — §21.3.7: "không phân
 *   bổ lô này cho đơn app / sỉ");
 * - hủy hàng / dùng nội bộ / sơ chế: không lọc theo ngày. Các đường này nên chỉ định đúng lô (`batchIds`) — FEFO tự chọn
 *   sẽ lấy lô quá hạn trước.
 */
export type DeductPurpose =
  'SALE_POS' | 'SALE_APP' | 'SALE_WHOLESALE' | 'TRANSFER' | 'SPOILAGE' | 'INTERNAL_USE' | 'PROCESS';

export interface FefoRequest {
  locationId: string;
  skuId: string;
  /** gam cần trừ: hàng cân / hàng gói khối lượng thay đổi / hàng cân theo quả; hàng đếm phải là 0 */
  qtyG: bigint;
  /** số đơn vị: hàng đếm (bắt buộc), số quả của hàng cân theo quả (tùy chọn); hàng cân khác phải là 0 */
  qtyUnits: number;
  purpose: DeductPurpose;
  /** độ chín khách chọn (đơn app / sỉ): lô đúng độ chín ưu tiên trước, rồi mới tới hạn dùng (§5.5) */
  ripenessStage?: number | null;
  /** chỉ trừ trong các lô này (quét tem lô / chứng từ chỉ định lô) */
  batchIds?: string[];
  /**
   * Cửa hàng cho âm tạm (§5.1 — quầy offline / cân lệch: hàng đã bán thật nên phải ghi được). Phần thiếu dồn vào lô cuối
   * đã trừ theo thứ tự FEFO; không còn lô nào có tồn ⇒ lô có số dư cập nhật gần nhất tại vị trí, rồi lô nhận gần nhất của
   * mặt hàng. Kho tổng KHÔNG BAO GIỜ âm — cờ này bị bỏ qua ở kho tổng.
   */
  allowShortfall?: boolean;
}

export interface BatchPick {
  batchId: string;
  batchCode: string;
  qtyG: bigint;
  qtyUnits: number;
}

export interface Candidate {
  batchId: string;
  batchCode: string;
  status: string;
  expiryDate: string | null;
  stopSellAppDate: string | null;
  receivedAt: Date;
  ripenessStage: number | null;
  onHandG: bigint;
  onHandUnits: number;
}

/**
 * Cách chia: theo gam; theo đơn vị; hàng cân theo quả có số quả (PIECE) ⇒ số quả là chiều chính, gam đi theo cùng lô;
 * hàng cân theo quả chỉ bán theo gam (GRAM_PIECES) ⇒ chia theo gam, lô hết gam thì lấy luôn số quả còn lại của lô.
 */
export type AllocMode = 'GRAM' | 'COUNT' | 'PIECE' | 'GRAM_PIECES';

const SALE: ReadonlySet<DeductPurpose> = new Set(['SALE_POS', 'SALE_APP', 'SALE_WHOLESALE', 'TRANSFER']);
const REMOTE: ReadonlySet<DeductPurpose> = new Set(['SALE_APP', 'SALE_WHOLESALE']);
const SELLABLE = ['ACTIVE', 'PENDING_COST'];
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const norm = (id: string) => id.toLowerCase();

/** Lô dùng được cho mục đích này vào ngày `day` (YYYY-MM-DD)? Lô chờ giá vẫn bán được (§ lãi gộp cảnh báo thiếu giá). */
export function usableFor(
  c: Pick<Candidate, 'status' | 'expiryDate' | 'stopSellAppDate'>,
  purpose: DeductPurpose,
  day: string,
) {
  if (!SELLABLE.includes(c.status)) return false;
  if (SALE.has(purpose) && c.expiryDate != null && c.expiryDate < day) return false;
  if (REMOTE.has(purpose) && c.stopSellAppDate != null && c.stopSellAppDate <= day) return false;
  return true;
}

/** Thứ tự FEFO: đúng độ chín (nếu có yêu cầu) → hạn dùng sớm (không có hạn xếp cuối) → nhận sớm → id lô (ổn định). */
export function fefoOrder(cs: Candidate[], ripeness?: number | null): Candidate[] {
  const key = (c: Candidate) => (ripeness != null && c.ripenessStage === ripeness ? 0 : 1);
  return [...cs].sort(
    (a, b) =>
      key(a) - key(b) ||
      cmp(a.expiryDate ?? '9999-12-31', b.expiryDate ?? '9999-12-31') ||
      a.receivedAt.getTime() - b.receivedAt.getTime() ||
      cmp(a.batchId, b.batchId),
  );
}

const minB = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * Chia lượng cần trừ cho các lô theo thứ tự đã sắp (thuần). Chỉ lấy từ lô còn tồn dương. Thiếu: có `shortfallTo` (lô nhận
 * phần thiếu — cho âm) ⇒ dồn vào đó; không ⇒ `null`. Tổng luôn đúng bằng yêu cầu ở cả hai chiều.
 *
 * Hàng cân theo quả (PIECE): chỉ xét lô còn CẢ gam lẫn quả (lô "còn quả hết gam" do số liệu trôi không chặn đơn hợp lệ —
 * đối soát báo để kiểm kê dọn). Số quả chia theo FEFO; lô bị lấy hết quả thì lấy hết gam của lô (tới mức còn cần), lô lấy
 * dở nhận phần gam còn lại tới mức nó có; còn dư gam ⇒ lấy thêm gam ở các lô khác theo thứ tự (kể cả lô chỉ còn gam), rồi
 * mới tới phần thiếu.
 */
export function allocate(
  ordered: Candidate[],
  qtyG: bigint,
  qtyUnits: number,
  mode: AllocMode,
  shortfallTo?: Pick<Candidate, 'batchId' | 'batchCode'> | null,
): BatchPick[] | null {
  const out: BatchPick[] = [];
  if (mode === 'GRAM' || mode === 'GRAM_PIECES') {
    let g = qtyG;
    for (const c of ordered) {
      if (g <= 0n) break;
      if (c.onHandG <= 0n) continue;
      const t = minB(g, c.onHandG);
      // hàng cân theo quả bán theo gam: lô hết gam ⇒ lấy luôn số quả còn lại (để lô về hết hàng, không còn "quả không gam")
      const u = mode === 'GRAM_PIECES' && t === c.onHandG ? Math.max(c.onHandUnits, 0) : 0;
      out.push({ batchId: c.batchId, batchCode: c.batchCode, qtyG: t, qtyUnits: u });
      g -= t;
    }
    if (g > 0n) return shortfallTo ? addTo(out, shortfallTo, g, 0) : null;
    return out;
  }
  if (mode === 'COUNT') {
    let u = qtyUnits;
    for (const c of ordered) {
      if (u <= 0) break;
      if (c.onHandUnits <= 0) continue;
      const t = Math.min(u, c.onHandUnits);
      out.push({ batchId: c.batchId, batchCode: c.batchCode, qtyG: 0n, qtyUnits: t });
      u -= t;
    }
    if (u > 0) return shortfallTo ? addTo(out, shortfallTo, 0n, u) : null;
    return out;
  }
  // PIECE — số quả trước
  const live = ordered.filter((c) => c.onHandUnits > 0 && c.onHandG > 0n);
  const byId = new Map(ordered.map((c) => [c.batchId, c]));
  let u = qtyUnits;
  for (const c of live) {
    if (u <= 0) break;
    const t = Math.min(u, c.onHandUnits);
    out.push({ batchId: c.batchId, batchCode: c.batchCode, qtyG: 0n, qtyUnits: t });
    u -= t;
  }
  if (u > 0) {
    if (!shortfallTo) return null;
    addTo(out, shortfallTo, 0n, u);
  }
  // gam: lô hết quả lấy hết gam; lô lấy dở lấy phần còn lại tới mức nó có
  let g = qtyG;
  const emptied = (p: BatchPick) => {
    const c = byId.get(p.batchId);
    return !!c && p.qtyUnits >= c.onHandUnits;
  };
  for (const pass of [true, false])
    for (const p of out) {
      const c = byId.get(p.batchId);
      if (!c || emptied(p) !== pass || g <= 0n) continue;
      const t = minB(c.onHandG > 0n ? c.onHandG : 0n, g);
      p.qtyG += t;
      g -= t;
    }
  // còn dư gam ⇒ lấy thêm ở các lô khác theo thứ tự (chỉ gam; có thể lấy gam của lô còn quả — tổng vẫn đúng, chỉ phân bổ
  // lại gam giữa các lô; số liệu trôi do đó hiện ở cảnh báo đối soát)
  for (const c of ordered) {
    if (g <= 0n) break;
    const taken = out.find((p) => p.batchId === c.batchId)?.qtyG ?? 0n;
    const spare = c.onHandG - taken;
    if (spare <= 0n) continue;
    const t = minB(spare, g);
    addTo(out, c, t, 0);
    g -= t;
  }
  if (g > 0n) return shortfallTo ? addTo(out, shortfallTo, g, 0) : null;
  return out;
}

function addTo(out: BatchPick[], to: Pick<Candidate, 'batchId' | 'batchCode'>, g: bigint, u: number): BatchPick[] {
  const hit = out.find((p) => p.batchId === to.batchId);
  if (hit) {
    hit.qtyG += g;
    hit.qtyUnits += u;
  } else out.push({ batchId: to.batchId, batchCode: to.batchCode, qtyG: g, qtyUnits: u });
  return out;
}

/** Khóa các lô (FOR UPDATE, id tăng dần — ERD §6.2). Trả id đã khóa được (lô không tồn tại bị bỏ). */
export async function lockBatches(db: Pick<LedgerDb, '$queryRaw'>, ids: string[]): Promise<string[]> {
  const sorted = [...new Set(ids.map(norm))].sort(cmp);
  if (!sorted.length) return [];
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM core.inventory_batches WHERE id = ANY(${sorted}::uuid[]) ORDER BY id FOR UPDATE`;
  return rows.map((r) => r.id);
}

interface Row extends Candidate {
  balanceUpdatedAt: Date;
}

/** Số dư của mặt hàng tại vị trí (mọi lô có dòng số dư; `positiveOnly` ⇒ chỉ lô còn tồn). Ngày dạng YYYY-MM-DD cố định. */
async function balances(
  db: LedgerDb,
  locationId: string,
  skuId: string,
  o: { batchIds?: string[] | null; positiveOnly: boolean },
): Promise<Row[]> {
  const ids = o.batchIds ?? null;
  const rows = await db.$queryRaw<
    {
      batch_id: string;
      code: string;
      status: string;
      expiry: string | null;
      stop_app: string | null;
      received_at: Date;
      ripeness: number | null;
      g: bigint;
      u: number;
      updated_at: Date;
    }[]
  >`
    SELECT b.id AS batch_id, b.code, b.status::text AS status, to_char(b.expiry_date, 'YYYY-MM-DD') AS expiry,
           to_char(b.stop_sell_app_date, 'YYYY-MM-DD') AS stop_app, b.received_at, b.ripeness_stage::int AS ripeness,
           s.on_hand_g AS g, s.on_hand_units AS u, s.updated_at
      FROM core.stock_balances s JOIN core.inventory_batches b ON b.id = s.batch_id
     WHERE s.location_id = ${locationId}::uuid AND s.sku_id = ${skuId}::uuid
       AND (NOT ${o.positiveOnly} OR s.on_hand_g > 0 OR s.on_hand_units > 0)
       AND (${ids}::uuid[] IS NULL OR b.id = ANY(${ids}::uuid[]))`;
  return rows.map((r) => ({
    batchId: r.batch_id,
    batchCode: r.code,
    status: r.status,
    expiryDate: r.expiry,
    stopSellAppDate: r.stop_app,
    receivedAt: r.received_at,
    ripenessStage: r.ripeness,
    onHandG: BigInt(r.g),
    onHandUnits: Number(r.u),
    balanceUpdatedAt: r.updated_at,
  }));
}

interface Prepared {
  r: FefoRequest;
  mode: AllocMode;
  shortfall: boolean;
  /** id lô sẽ khóa cho yêu cầu này */
  ids: string[];
  /** lô dự phòng nhận phần thiếu (chỉ khi cho âm) */
  fallback: Pick<Candidate, 'batchId' | 'batchCode'> | null;
}

async function prepare(db: LedgerDb, r: FefoRequest, day: string): Promise<Prepared> {
  if (r.qtyG < 0n || !Number.isSafeInteger(r.qtyUnits) || r.qtyUnits < 0 || (r.qtyG === 0n && r.qtyUnits === 0))
    throw new AppError('INVALID_REQUEST', 'Lượng cần trừ phải là số nguyên lớn hơn 0');
  const meta = await db.$queryRaw<{ t: SaleUnitType; wh: boolean | null }[]>`
    SELECT s.sale_unit_type::text AS t,
           (SELECT warehouse_id IS NOT NULL FROM core.locations WHERE id = ${r.locationId}::uuid) AS wh
      FROM core.skus s WHERE s.id = ${r.skuId}::uuid`;
  const m = meta[0];
  if (!m || m.wh == null) throw new AppError('INVALID_REQUEST', 'Mặt hàng hoặc vị trí không tồn tại');
  const base = stockBase(m.t);
  let mode: AllocMode;
  if (base === 'COUNT') {
    if (r.qtyG !== 0n || r.qtyUnits === 0)
      throw new AppError('INVALID_REQUEST', 'Hàng đếm chỉ trừ theo số đơn vị (không theo gam)');
    mode = 'COUNT';
  } else if (base === 'GRAM') {
    if (r.qtyG === 0n) throw new AppError('INVALID_REQUEST', 'Hàng cân phải trừ theo gam');
    if (r.qtyUnits > 0 && m.t !== 'PIECE_BY_WEIGHT')
      throw new AppError('INVALID_REQUEST', 'Hàng cân chỉ trừ theo gam (không theo số đơn vị)');
    mode = r.qtyUnits > 0 ? 'PIECE' : m.t === 'PIECE_BY_WEIGHT' ? 'GRAM_PIECES' : 'GRAM';
  } else throw new AppError('INVALID_REQUEST', 'Mặt hàng dịch vụ không có tồn kho');
  const shortfall = !!r.allowShortfall && !m.wh;
  const pinned = r.batchIds?.map(norm) ?? null;
  // chỉ lô còn tồn và dùng được — KHÔNG khóa cả lịch sử lô của mặt hàng tại vị trí (review lát 2)
  const pos = (await balances(db, r.locationId, r.skuId, { batchIds: pinned, positiveOnly: true })).filter((c) =>
    usableFor(c, r.purpose, day),
  );
  const ids = pos.map((c) => c.batchId);
  const fallback = shortfall ? await fallbackBatch(db, r, pinned, day) : null;
  if (fallback) ids.push(fallback.batchId);
  return { r, mode, shortfall, ids, fallback };
}

/**
 * Chọn lô FEFO cho NHIỀU dòng của một chứng từ và KHÓA chúng một lần (chưa ghi phát sinh): đọc ứng viên mọi dòng → khóa
 * hợp các lô (id tăng dần) → đọc lại số dư SAU khóa → lọc, sắp, chia theo thứ tự dòng (dòng trước đã lấy thì dòng sau
 * thấy phần còn lại). Thiếu hàng ⇒ `STOCK_INSUFFICIENT` (trừ cửa hàng cho âm tạm).
 */
export async function pickFefoMany(
  db: LedgerDb,
  reqs: FefoRequest[],
  day = vnDay(),
  /** lô khác chứng từ sẽ ghi (vd điều chỉnh tăng khi kiểm kê, chênh lệch khi nhận điều chuyển) — khóa cùng MỘT lần */
  extraLockIds: string[] = [],
): Promise<BatchPick[][]> {
  const preps: Prepared[] = [];
  for (const r of reqs) preps.push(await prepare(db, r, day));
  await lockBatches(db, [...preps.flatMap((p) => p.ids), ...extraLockIds]);
  // tồn còn lại sau các dòng trước (cùng vị trí, cùng lô)
  const used = new Map<string, { g: bigint; u: number }>();
  const key = (loc: string, b: string) => `${loc}|${b}`;
  const out: BatchPick[][] = [];
  for (const p of preps) {
    const { r } = p;
    const locked = new Set(p.ids.map(norm));
    const rows = locked.size
      ? (await balances(db, r.locationId, r.skuId, { batchIds: [...locked], positiveOnly: false })).map((c) => {
          const d = used.get(key(r.locationId, c.batchId));
          return d ? { ...c, onHandG: c.onHandG - d.g, onHandUnits: c.onHandUnits - d.u } : c;
        })
      : [];
    const usable = fefoOrder(
      rows.filter((c) => usableFor(c, r.purpose, day)),
      r.ripenessStage,
    );
    let target: Pick<Candidate, 'batchId' | 'batchCode'> | null = null;
    if (p.shortfall) target = shortfallTarget(usable, p.mode) ?? (await stillOpen(db, p.fallback));
    const picks = allocate(usable, r.qtyG, r.qtyUnits, p.mode, target);
    if (!picks || !picks.length)
      throw new AppError('STOCK_INSUFFICIENT', 'Không đủ hàng dùng được tại vị trí này để trừ', { sku: r.skuId });
    for (const x of picks) {
      const k = key(r.locationId, x.batchId);
      const d = used.get(k) ?? { g: 0n, u: 0 };
      used.set(k, { g: d.g + x.qtyG, u: d.u + x.qtyUnits });
    }
    out.push(picks);
  }
  return out;
}

/**
 * GỢI Ý lô FEFO (chỉ đọc, KHÔNG khóa, không cho âm) — cho phiếu tạm (điều chuyển, đơn sỉ…): bước ghi sổ sau đó tự khóa và
 * kiểm lại tồn. Không giữ khóa lô ⇒ không thể kẹt khóa với luồng xuất / bán đang chạy.
 */
export async function suggestFefo(db: LedgerDb, r: FefoRequest, day = vnDay()): Promise<BatchPick[]> {
  const p = await prepare(db, { ...r, allowShortfall: false }, day);
  const rows = p.ids.length ? await balances(db, r.locationId, r.skuId, { batchIds: p.ids, positiveOnly: true }) : [];
  const usable = fefoOrder(
    rows.filter((c) => usableFor(c, r.purpose, day)),
    r.ripenessStage,
  );
  const picks = allocate(usable, r.qtyG, r.qtyUnits, p.mode, null);
  if (!picks || !picks.length)
    throw new AppError('STOCK_INSUFFICIENT', 'Không đủ hàng dùng được tại vị trí này', { sku: r.skuId });
  return picks;
}

/** Chọn lô FEFO cho một dòng (một mặt hàng). Chứng từ nhiều dòng PHẢI dùng `pickFefoMany` (một lần khóa). */
export async function pickFefo(db: LedgerDb, r: FefoRequest, day = vnDay()): Promise<BatchPick[]> {
  return (await pickFefoMany(db, [r], day))[0] as BatchPick[];
}

/** lô dự phòng chọn TRƯỚC khóa: đọc lại sau khóa — đã bị loại bỏ (WRITTEN_OFF) ⇒ không dùng (thiếu hàng), không khóa lại */
async function stillOpen(
  db: LedgerDb,
  fb: Pick<Candidate, 'batchId' | 'batchCode'> | null,
): Promise<Pick<Candidate, 'batchId' | 'batchCode'> | null> {
  if (!fb) return null;
  const r = await db.$queryRaw<{ ok: boolean }[]>`
    SELECT status <> 'WRITTEN_OFF' AS ok FROM core.inventory_batches WHERE id = ${fb.batchId}::uuid`;
  return r[0]?.ok ? fb : null;
}

/** lô nhận phần thiếu: lô dùng được cuối theo FEFO còn tồn ở chiều chính (hàng cân theo quả: còn cả gam lẫn quả) */
function shortfallTarget(usable: Candidate[], mode: AllocMode): Candidate | null {
  const pos = (c: Candidate) =>
    mode === 'COUNT' ? c.onHandUnits > 0 : mode === 'PIECE' ? c.onHandUnits > 0 && c.onHandG > 0n : c.onHandG > 0n;
  const live = usable.filter(pos);
  return live.length ? (live[live.length - 1] as Candidate) : null;
}

/**
 * MỘT lô dự phòng nhận phần thiếu khi cho âm (đọc trước khi khóa, khóa cùng lượt): lô có số dư tại vị trí cập nhật gần
 * nhất — ưu tiên lô dùng được cho mục đích (không rơi vào lô quá hạn nếu tránh được); không có ⇒ lô nhận gần nhất của mặt
 * hàng (ưu tiên lô chưa quá hạn). Không lô nào ⇒ `null` (thiếu hàng).
 */
async function fallbackBatch(
  db: LedgerDb,
  r: FefoRequest,
  pinned: string[] | null,
  day: string,
): Promise<Pick<Candidate, 'batchId' | 'batchCode'> | null> {
  const recent = await db.$queryRaw<
    { id: string; code: string; status: string; expiry: string | null; stop_app: string | null }[]
  >`
    SELECT b.id, b.code, b.status::text AS status, to_char(b.expiry_date, 'YYYY-MM-DD') AS expiry,
           to_char(b.stop_sell_app_date, 'YYYY-MM-DD') AS stop_app
      FROM core.stock_balances s JOIN core.inventory_batches b ON b.id = s.batch_id
     WHERE s.location_id = ${r.locationId}::uuid AND s.sku_id = ${r.skuId}::uuid AND b.status <> 'WRITTEN_OFF'
       AND (${pinned}::uuid[] IS NULL OR b.id = ANY(${pinned}::uuid[]))
     ORDER BY s.updated_at DESC, b.id DESC LIMIT 20`;
  const pick = (xs: typeof recent) => {
    const ok = xs.find((x) =>
      usableFor(
        { status: x.status === 'DEPLETED' ? 'ACTIVE' : x.status, expiryDate: x.expiry, stopSellAppDate: x.stop_app },
        r.purpose,
        day,
      ),
    );
    const x = ok ?? xs[0];
    return x ? { batchId: x.id, batchCode: x.code } : null;
  };
  const a = pick(recent);
  if (a) return a;
  const any = await db.$queryRaw<
    { id: string; code: string; status: string; expiry: string | null; stop_app: string | null }[]
  >`
    SELECT id, code, status::text AS status, to_char(expiry_date, 'YYYY-MM-DD') AS expiry,
           to_char(stop_sell_app_date, 'YYYY-MM-DD') AS stop_app
      FROM core.inventory_batches
     WHERE sku_id = ${r.skuId}::uuid AND status <> 'WRITTEN_OFF'
       AND (${pinned}::uuid[] IS NULL OR id = ANY(${pinned}::uuid[]))
     ORDER BY received_at DESC, id DESC LIMIT 20`;
  return pick(any);
}

export interface MovementInput {
  locationId: string;
  batchId: string;
  skuId: string;
  movementType: Prisma.StockMovementUncheckedCreateInput['movementType'];
  qtyG: bigint;
  qtyUnits: number;
  costAmount: bigint | null;
  sourceType: string;
  sourceId: string;
  sourceLineId?: string | null;
  reversalOfId?: string | null;
  reasonCode?: string | null;
  createdBy: string;
}

/**
 * Ghi phát sinh: khóa các lô liên quan (bên gọi nên đã khóa trước cùng mọi lô khác của chứng từ — khóa lại không chờ),
 * chèn theo (vị trí, lô) tăng dần, rồi đồng bộ trạng thái hết hàng. `day` = ngày nghiệp vụ (nên cùng ngày đã dùng để
 * chọn lô). Trả id phát sinh theo thứ tự đầu vào.
 */
export async function postMovements(db: LedgerDb, ms: MovementInput[], day = vnDay()): Promise<string[]> {
  await lockBatches(
    db,
    ms.map((m) => m.batchId),
  );
  const withId = ms.map((m) => ({ m, id: uuidv7() }));
  // cùng (vị trí, lô): dòng tăng chèn TRƯỚC dòng giảm — số dư kho tổng không âm tạm giữa hai dòng (trigger chặn từng dòng)
  // ba nhóm: không thành phần âm → trái dấu (vd gam tăng, quả giảm) → không thành phần dương
  const sign = (x: MovementInput) => {
    const neg = x.qtyG < 0n || x.qtyUnits < 0;
    const pos = x.qtyG > 0n || x.qtyUnits > 0;
    return neg ? (pos ? 1 : 2) : 0;
  };
  const ordered = [...withId].sort(
    (a, b) =>
      cmp(norm(a.m.locationId), norm(b.m.locationId)) ||
      cmp(norm(a.m.batchId), norm(b.m.batchId)) ||
      sign(a.m) - sign(b.m),
  );
  for (const { m, id } of ordered)
    await stockWrite(() =>
      db.stockMovement.create({
        data: {
          id,
          businessDate: new Date(day),
          locationId: m.locationId,
          batchId: m.batchId,
          skuId: m.skuId,
          movementType: m.movementType,
          qtyG: m.qtyG,
          qtyUnits: m.qtyUnits,
          costAmount: m.costAmount,
          sourceType: m.sourceType,
          sourceId: m.sourceId,
          sourceLineId: m.sourceLineId ?? null,
          reversalOfId: m.reversalOfId ?? null,
          reasonCode: m.reasonCode ?? null,
          createdBy: m.createdBy,
        },
      }),
    );
  await syncBatchStatus(
    db,
    ms.map((m) => m.batchId),
  );
  return withId.map((x) => x.id);
}

/**
 * Lô hết hàng tự động (CP05 §8): tổng tồn mọi vị trí = 0 (gam và đơn vị) và không vị trí nào dương ⇒ `DEPLETED`; có tồn
 * dương trở lại ⇒ mở lại (`ACTIVE` nếu đã có giá, `PENDING_COST` nếu chưa). Tồn âm (cửa hàng bán âm tạm) không đổi trạng
 * thái. Lô `WRITTEN_OFF` không đụng. Gọi khi đang giữ khóa các lô. Đổi trạng thái tăng `version` của lô ⇒ màn sửa giá lô
 * đang mở sẽ nhận xung đột phiên bản và tải lại (chủ đích: trạng thái hiển thị đã cũ).
 */
export async function syncBatchStatus(db: Pick<LedgerDb, '$executeRaw'>, batchIds: string[]): Promise<void> {
  const ids = [...new Set(batchIds.map(norm))].sort(cmp);
  if (!ids.length) return;
  await db.$executeRaw`
    WITH t AS (
      SELECT b.id, b.status, b.invoice_amount,
             COALESCE(sum(s.on_hand_g), 0) AS g, COALESCE(sum(s.on_hand_units), 0) AS u,
             bool_or(s.on_hand_g > 0 OR s.on_hand_units > 0) AS any_pos
        FROM core.inventory_batches b LEFT JOIN core.stock_balances s ON s.batch_id = b.id
       WHERE b.id = ANY(${ids}::uuid[])
       GROUP BY b.id
    ), want AS (
      SELECT id,
             CASE
               WHEN status IN ('ACTIVE', 'PENDING_COST') AND g = 0 AND u = 0 AND NOT COALESCE(any_pos, false)
                 THEN 'DEPLETED'
               WHEN status = 'DEPLETED' AND COALESCE(any_pos, false)
                 THEN CASE WHEN invoice_amount IS NULL THEN 'PENDING_COST' ELSE 'ACTIVE' END
               ELSE status::text
             END AS s
        FROM t
    )
    UPDATE core.inventory_batches b SET status = want.s::core."BatchStatus", version = b.version + 1
      FROM want WHERE want.id = b.id AND b.status::text <> want.s`;
}
