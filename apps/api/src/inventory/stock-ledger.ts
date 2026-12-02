import { v7 as uuidv7 } from 'uuid';
import { AppError } from '../common/errors';
import type { Prisma } from '../generated/prisma/client';
import { purchasingWrite, vnDay } from '../purchasing/purchasing-db';

/**
 * Lõi trừ kho theo lô (CP06 lát 2 — SPEC §5.1, §5.5, §21.3.7; ADR-005; ERD §6.2).
 *
 * Bất biến khóa: MỌI giao dịch làm GIẢM tồn của một lô phải khóa dòng lô (`inventory_batches … FOR UPDATE`, id tăng dần)
 * TRƯỚC khi đọc số dư để quyết định ⇒ hai giao dịch trừ cùng lô xếp hàng ở khóa lô; giao dịch sau đọc số dư mới (READ
 * COMMITTED: mỗi câu một ảnh chụp) ⇒ không trừ quá. Phát sinh chèn theo (vị trí, lô) tăng dần — trigger số dư khóa theo
 * đúng thứ tự đó. Trạng thái lô hết hàng / mở lại cập nhật khi đang giữ khóa lô.
 */
/** phần client Prisma lõi sổ kho cần (client trong transaction của TransactionHost hoặc `$transaction`) */
export interface LedgerDb {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  stockMovement: { create(args: { data: Prisma.StockMovementUncheckedCreateInput }): Promise<unknown> };
}

/**
 * Mục đích trừ kho ⇒ bộ lọc lô:
 * - bán tại quầy: bỏ lô quá hạn dùng;
 * - bán qua app / đơn sỉ: bỏ lô quá hạn dùng và lô đã tới ngày ngừng bán qua app (§21.3.7);
 * - điều chuyển: bỏ lô quá hạn dùng (không đưa hàng hết hạn xuống cửa hàng);
 * - hủy hàng / dùng nội bộ / sơ chế: không lọc theo ngày (hàng hết hạn chỉ được xử lý theo các đường này).
 */
export type DeductPurpose =
  'SALE_POS' | 'SALE_APP' | 'SALE_WHOLESALE' | 'TRANSFER' | 'SPOILAGE' | 'INTERNAL_USE' | 'PROCESS';

export interface FefoRequest {
  locationId: string;
  skuId: string;
  /** gam cần trừ (hàng cân / hàng cân theo quả) */
  qtyG: bigint;
  /** số đơn vị cần trừ (hàng đếm / số quả của hàng cân theo quả) */
  qtyUnits: number;
  purpose: DeductPurpose;
  /** độ chín khách chọn (đơn app / sỉ): lô đúng độ chín ưu tiên trước, rồi mới tới hạn dùng (§5.5) */
  ripenessStage?: number | null;
  /** ngày làm việc YYYY-MM-DD (mặc định hôm nay giờ Việt Nam) */
  day?: string;
  /**
   * Cửa hàng cho âm tạm (§5.1 — quầy offline / cân lệch): phần thiếu dồn vào lô cuối của thứ tự FEFO. Kho tổng KHÔNG BAO
   * GIỜ âm (trigger số dư chặn) — cờ này bị bỏ qua ở kho tổng.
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

const SALE: ReadonlySet<DeductPurpose> = new Set(['SALE_POS', 'SALE_APP', 'SALE_WHOLESALE', 'TRANSFER']);
const REMOTE: ReadonlySet<DeductPurpose> = new Set(['SALE_APP', 'SALE_WHOLESALE']);
const SELLABLE = ['ACTIVE', 'PENDING_COST'];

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

/** Thứ tự FEFO: đúng độ chín (nếu có yêu cầu) → hạn dùng sớm (không có hạn xếp cuối) → nhận sớm → mã lô (ổn định). */
export function fefoOrder(cs: Candidate[], ripeness?: number | null): Candidate[] {
  const key = (c: Candidate) => (ripeness != null && c.ripenessStage === ripeness ? 0 : 1);
  return [...cs].sort(
    (a, b) =>
      key(a) - key(b) ||
      (a.expiryDate ?? '9999-12-31').localeCompare(b.expiryDate ?? '9999-12-31') ||
      a.receivedAt.getTime() - b.receivedAt.getTime() ||
      a.batchId.localeCompare(b.batchId),
  );
}

/**
 * Chia lượng cần trừ cho các lô theo thứ tự đã sắp (thuần — không đụng cơ sở dữ liệu). Hai chiều gam / đơn vị chia độc lập
 * theo cùng thứ tự. Thiếu: `shortfall` ⇒ dồn vào lô cuối (cho âm), không ⇒ trả `null`.
 */
export function allocate(ordered: Candidate[], qtyG: bigint, qtyUnits: number, shortfall: boolean): BatchPick[] | null {
  let g = qtyG;
  let u = qtyUnits;
  const out: BatchPick[] = [];
  for (const c of ordered) {
    if (g <= 0n && u <= 0) break;
    const tg = c.onHandG > 0n ? (g < c.onHandG ? g : c.onHandG) : 0n;
    const tu = c.onHandUnits > 0 ? Math.min(u, c.onHandUnits) : 0;
    if (tg === 0n && tu === 0) continue;
    out.push({ batchId: c.batchId, batchCode: c.batchCode, qtyG: tg, qtyUnits: tu });
    g -= tg;
    u -= tu;
  }
  if (g <= 0n && u <= 0) return out;
  if (!shortfall || !ordered.length) return null;
  const last = ordered[ordered.length - 1] as Candidate;
  const hit = out.find((p) => p.batchId === last.batchId);
  if (hit) {
    hit.qtyG += g > 0n ? g : 0n;
    hit.qtyUnits += u > 0 ? u : 0;
  } else out.push({ batchId: last.batchId, batchCode: last.batchCode, qtyG: g > 0n ? g : 0n, qtyUnits: u > 0 ? u : 0 });
  return out;
}

/** Khóa các lô (FOR UPDATE, id tăng dần — ERD §6.2). Trả id đã khóa được (lô không tồn tại bị bỏ). */
export async function lockBatches(db: LedgerDb, ids: string[]): Promise<string[]> {
  const sorted = [...new Set(ids)].sort();
  if (!sorted.length) return [];
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM core.inventory_batches WHERE id = ANY(${sorted}::uuid[]) ORDER BY id FOR UPDATE`;
  return rows.map((r) => r.id);
}

async function candidates(db: LedgerDb, locationId: string, skuId: string, batchIds?: string[]): Promise<Candidate[]> {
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
    }[]
  >`
    SELECT b.id AS batch_id, b.code, b.status::text AS status, b.expiry_date::text AS expiry,
           b.stop_sell_app_date::text AS stop_app, b.received_at, b.ripeness_stage::int AS ripeness,
           s.on_hand_g AS g, s.on_hand_units AS u
      FROM core.stock_balances s JOIN core.inventory_batches b ON b.id = s.batch_id
     WHERE s.location_id = ${locationId}::uuid AND s.sku_id = ${skuId}::uuid
       AND (s.on_hand_g > 0 OR s.on_hand_units > 0)
       AND (${batchIds ?? null}::uuid[] IS NULL OR b.id = ANY(${batchIds ?? null}::uuid[]))`;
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
  }));
}

async function isWarehouse(db: LedgerDb, locationId: string): Promise<boolean> {
  const r = await db.$queryRaw<{ wh: boolean }[]>`
    SELECT warehouse_id IS NOT NULL AS wh FROM core.locations WHERE id = ${locationId}::uuid`;
  return r[0]?.wh ?? false;
}

/**
 * Chọn lô FEFO và KHÓA chúng (chưa ghi phát sinh). Đọc ứng viên → khóa lô (id tăng dần) → đọc lại số dư SAU khóa → lọc,
 * sắp, chia. Thiếu hàng ⇒ `STOCK_INSUFFICIENT` (trừ khi cửa hàng cho âm tạm).
 */
export async function pickFefo(db: LedgerDb, r: FefoRequest): Promise<BatchPick[]> {
  if (r.qtyG < 0n || r.qtyUnits < 0 || (r.qtyG === 0n && r.qtyUnits === 0))
    throw new AppError('INVALID_REQUEST', 'Lượng cần trừ phải lớn hơn 0');
  const day = r.day ?? vnDay();
  const first = (await candidates(db, r.locationId, r.skuId)).filter((c) => usableFor(c, r.purpose, day));
  const locked = await lockBatches(
    db,
    first.map((c) => c.batchId),
  );
  // sau khóa: số dư / trạng thái có thể đã đổi bởi giao dịch vừa nhả khóa ⇒ đọc lại, lọc lại
  const fresh = locked.length
    ? (await candidates(db, r.locationId, r.skuId, locked)).filter((c) => usableFor(c, r.purpose, day))
    : [];
  const shortfall = !!r.allowShortfall && !(await isWarehouse(db, r.locationId));
  const picks = allocate(fefoOrder(fresh, r.ripenessStage), r.qtyG, r.qtyUnits, shortfall);
  if (!picks) throw new AppError('STOCK_INSUFFICIENT', 'Không đủ hàng dùng được tại vị trí này để trừ');
  return picks;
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
  businessDate?: string;
}

/**
 * Ghi phát sinh (các lô liên quan PHẢI đang bị khóa bởi transaction này) theo (vị trí, lô) tăng dần, rồi đồng bộ trạng
 * thái hết hàng của các lô. Trả id phát sinh theo thứ tự đầu vào.
 */
export async function postMovements(db: LedgerDb, ms: MovementInput[]): Promise<string[]> {
  const withId = ms.map((m) => ({ m, id: uuidv7() }));
  const ordered = [...withId].sort(
    (a, b) => a.m.locationId.localeCompare(b.m.locationId) || a.m.batchId.localeCompare(b.m.batchId),
  );
  const today = vnDay();
  for (const { m, id } of ordered)
    await purchasingWrite(() =>
      db.stockMovement.create({
        data: {
          id,
          businessDate: new Date(m.businessDate ?? today),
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
 * Lô hết hàng tự động (CP05 §8): tổng tồn mọi vị trí = 0 (gam và đơn vị) ⇒ `DEPLETED`; có tồn dương trở lại ⇒ mở lại
 * (`ACTIVE` nếu đã có giá, `PENDING_COST` nếu chưa). Tồn âm (cửa hàng bán âm tạm) không đổi trạng thái. Lô `WRITTEN_OFF`
 * không đụng. Gọi khi đang giữ khóa các lô.
 */
export async function syncBatchStatus(db: LedgerDb, batchIds: string[]): Promise<void> {
  const ids = [...new Set(batchIds)].sort();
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
