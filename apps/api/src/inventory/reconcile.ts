import type { LedgerDb } from './stock-ledger';

export interface LedgerMismatch {
  locationId: string;
  batchId: string;
  balanceG: string;
  movementG: string;
  balanceUnits: string;
  movementUnits: string;
}
export interface StatusDrift {
  batchId: string;
  code: string;
  status: string;
  expected: string;
}
/** hàng cân theo quả: số dư tại một vị trí còn gam mà hết quả (hoặc ngược lại) — số liệu trôi, cần kiểm kê dọn */
export interface PieceDrift {
  locationId: string;
  batchId: string;
  code: string;
  onHandG: string;
  onHandUnits: string;
}
/** phiếu kiểm đã hoàn thành mà phiếu hủy "hủy ngay" liên kết chưa hoàn thành — lượng hủy đã loại khỏi hao hụt kiểm kê nhưng chưa trừ kho */
export interface PendingSpoilage {
  stocktakeCode: string;
  spoilageCode: string;
  status: string;
}
export interface ReconcileReport {
  /** sổ kho khớp số dư và trạng thái lô đúng (cảnh báo hàng cân theo quả không tính vào đây) */
  ok: boolean;
  /** có danh sách bị cắt ở 1.000 dòng (còn nhiều hơn) */
  truncated: boolean;
  ledger: LedgerMismatch[];
  batchStatus: StatusDrift[];
  /** cảnh báo cho kiểm kê (không làm lệnh thất bại) */
  pieceDrift: PieceDrift[];
  /** cảnh báo: phiếu hủy liên kết kiểm kê còn treo (không làm lệnh thất bại) */
  pendingSpoilage: PendingSpoilage[];
}

const LIMIT = 1000;

/**
 * Đối soát sổ kho (lệnh nghiệm thu module kho — CP06, REGRESSION.md): (1) tổng phát sinh = số dư theo (vị trí, lô)
 * (`core.stock_reconcile()`); (2) trạng thái hết hàng của lô khớp tồn (cùng quy tắc `syncBatchStatus`); (3) cảnh báo hàng
 * cân theo quả còn gam mà hết quả / còn quả mà hết gam; (4) cảnh báo phiếu hủy liên kết kiểm kê còn treo. Chỉ đọc, quét toàn sổ ⇒ chạy như lệnh nghiệm thu / chạy đêm, KHÔNG
 * gọi trong request. Muốn các phần cùng một ảnh chụp ⇒ gọi trong transaction REPEATABLE READ chỉ đọc (lệnh đối soát làm vậy).
 */
export async function reconcile(db: Pick<LedgerDb, '$queryRaw'>): Promise<ReconcileReport> {
  const ledger = await db.$queryRaw<
    {
      location_id: string;
      batch_id: string;
      balance_g: bigint;
      movement_g: bigint;
      balance_units: bigint;
      movement_units: bigint;
    }[]
  >`SELECT * FROM core.stock_reconcile() ORDER BY location_id, batch_id LIMIT ${LIMIT + 1}`;
  const drift = await db.$queryRaw<{ id: string; code: string; status: string; expected: string }[]>`
    WITH t AS (
      SELECT b.id, b.code, b.status::text AS status, b.invoice_amount,
             COALESCE(sum(s.on_hand_g), 0) AS g, COALESCE(sum(s.on_hand_units), 0) AS u,
             COALESCE(bool_or(s.on_hand_g > 0 OR s.on_hand_units > 0), false) AS any_pos
        FROM core.inventory_batches b LEFT JOIN core.stock_balances s ON s.batch_id = b.id
       WHERE b.status <> 'WRITTEN_OFF'
       GROUP BY b.id
    ), e AS (
      SELECT id, code, status,
             CASE WHEN status IN ('ACTIVE', 'PENDING_COST') AND g = 0 AND u = 0 AND NOT any_pos THEN 'DEPLETED'
                  WHEN status = 'DEPLETED' AND any_pos
                    THEN CASE WHEN invoice_amount IS NULL THEN 'PENDING_COST' ELSE 'ACTIVE' END
                  ELSE status END AS expected
        FROM t
    )
    SELECT id, code, status, expected FROM e WHERE status <> expected ORDER BY code LIMIT ${LIMIT + 1}`;
  const pieces = await db.$queryRaw<{ location_id: string; batch_id: string; code: string; g: bigint; u: number }[]>`
    SELECT s.location_id, s.batch_id, b.code, s.on_hand_g AS g, s.on_hand_units AS u
      FROM core.stock_balances s JOIN core.skus k ON k.id = s.sku_id JOIN core.inventory_batches b ON b.id = s.batch_id
     WHERE k.sale_unit_type = 'PIECE_BY_WEIGHT'
       AND ((s.on_hand_g > 0 AND s.on_hand_units <= 0) OR (s.on_hand_units > 0 AND s.on_hand_g <= 0))
     ORDER BY b.code, s.location_id LIMIT ${LIMIT + 1}`;
  const spoil = await db.$queryRaw<{ st: string; sp: string; status: string }[]>`
    SELECT k.code AS st, s.code AS sp, s.status::text AS status
      FROM core.spoilage_logs s JOIN core.stocktakes k ON k.id = s.stocktake_id
     WHERE k.status = 'COMPLETED' AND s.status <> 'COMPLETED'
     ORDER BY k.code, s.code LIMIT ${LIMIT + 1}`;
  return {
    ok: ledger.length === 0 && drift.length === 0,
    truncated: ledger.length > LIMIT || drift.length > LIMIT || pieces.length > LIMIT || spoil.length > LIMIT,
    ledger: ledger.slice(0, LIMIT).map((r) => ({
      locationId: r.location_id,
      batchId: r.batch_id,
      balanceG: String(r.balance_g),
      movementG: String(r.movement_g),
      balanceUnits: String(r.balance_units),
      movementUnits: String(r.movement_units),
    })),
    batchStatus: drift
      .slice(0, LIMIT)
      .map((r) => ({ batchId: r.id, code: r.code, status: r.status, expected: r.expected })),
    pieceDrift: pieces.slice(0, LIMIT).map((r) => ({
      locationId: r.location_id,
      batchId: r.batch_id,
      code: r.code,
      onHandG: String(r.g),
      onHandUnits: String(r.u),
    })),
    pendingSpoilage: spoil.slice(0, LIMIT).map((r) => ({ stocktakeCode: r.st, spoilageCode: r.sp, status: r.status })),
  };
}
