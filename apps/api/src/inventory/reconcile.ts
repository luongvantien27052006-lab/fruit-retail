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
export interface ReconcileReport {
  ok: boolean;
  /** danh sách lệch bị cắt ở 1.000 dòng mỗi loại (còn nhiều hơn) */
  truncated: boolean;
  ledger: LedgerMismatch[];
  batchStatus: StatusDrift[];
}

/**
 * Đối soát sổ kho (lệnh nghiệm thu module kho — CP06, REGRESSION.md): (1) tổng phát sinh = số dư theo (vị trí, lô)
 * (`core.stock_reconcile()`); (2) trạng thái hết hàng của lô khớp tồn (cùng quy tắc `syncBatchStatus`). Chỉ đọc, quét
 * toàn sổ ⇒ chạy như lệnh nghiệm thu / chạy đêm, KHÔNG gọi trong request. Muốn hai phần cùng một ảnh chụp ⇒ gọi trong
 * transaction REPEATABLE READ chỉ đọc (lệnh đối soát làm vậy).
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
  >`SELECT * FROM core.stock_reconcile() ORDER BY location_id, batch_id LIMIT 1000`;
  const drift = await db.$queryRaw<{ id: string; code: string; status: string; expected: string }[]>`
    WITH t AS (
      SELECT b.id, b.code, b.status::text AS status, b.invoice_amount,
             COALESCE(sum(s.on_hand_g), 0) AS g, COALESCE(sum(s.on_hand_units), 0) AS u,
             COALESCE(bool_or(s.on_hand_g > 0 OR s.on_hand_units > 0), false) AS any_pos
        FROM core.inventory_batches b LEFT JOIN core.stock_balances s ON s.batch_id = b.id
       WHERE b.status <> 'WRITTEN_OFF'
       GROUP BY b.id
    )
    SELECT id, code, status,
           CASE WHEN status IN ('ACTIVE', 'PENDING_COST') AND g = 0 AND u = 0 AND NOT any_pos THEN 'DEPLETED'
                WHEN status = 'DEPLETED' AND any_pos
                  THEN CASE WHEN invoice_amount IS NULL THEN 'PENDING_COST' ELSE 'ACTIVE' END
                ELSE status END AS expected
      FROM t
     WHERE status <> CASE WHEN status IN ('ACTIVE', 'PENDING_COST') AND g = 0 AND u = 0 AND NOT any_pos THEN 'DEPLETED'
                          WHEN status = 'DEPLETED' AND any_pos
                            THEN CASE WHEN invoice_amount IS NULL THEN 'PENDING_COST' ELSE 'ACTIVE' END
                          ELSE status END
     ORDER BY code LIMIT 1000`;
  const out: ReconcileReport = {
    ok: ledger.length === 0 && drift.length === 0,
    truncated: ledger.length >= 1000 || drift.length >= 1000,
    ledger: ledger.map((r) => ({
      locationId: r.location_id,
      batchId: r.batch_id,
      balanceG: String(r.balance_g),
      movementG: String(r.movement_g),
      balanceUnits: String(r.balance_units),
      movementUnits: String(r.movement_units),
    })),
    batchStatus: drift.map((r) => ({ batchId: r.id, code: r.code, status: r.status, expected: r.expected })),
  };
  return out;
}
