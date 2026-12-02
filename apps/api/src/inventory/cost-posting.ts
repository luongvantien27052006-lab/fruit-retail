import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../common/audit-outbox.service';
import { AppError } from '../common/errors';
import { vnDay } from '../common/stock-db';
import type { Prisma } from '../generated/prisma/client';
import { batchValue } from './valuation';

type Db = Tx['tx'];

/**
 * Lô đang có hàng trên đường điều chuyển ⇒ chưa sửa giá được: nhận hàng chuyển nguyên giá trị lúc xuất ra khỏi vị trí đang
 * vận chuyển (vị trí đó luôn về 0) và hủy phiếu đang vận chuyển đảo đúng phát sinh lúc xuất — đổi giá trị ở giữa sẽ để lại
 * giá trị treo ở vị trí đang vận chuyển. Gọi SAU khi khóa lô (phát sinh điều chuyển cũng khóa lô trước).
 */
export async function assertNotInTransit(db: Db, batchIds: string[], what: string) {
  if (!batchIds.length) return;
  const rows = await db.$queryRaw<{ code: string }[]>`
    SELECT DISTINCT b.code FROM core.stock_balances s
      JOIN core.locations l ON l.id = s.location_id
      JOIN core.inventory_batches b ON b.id = s.batch_id
     WHERE s.batch_id = ANY(${batchIds}::uuid[]) AND l.type = 'IN_TRANSIT' AND (s.on_hand_g <> 0 OR s.on_hand_units <> 0)
     ORDER BY b.code`;
  if (rows.length)
    throw new AppError(
      'INVALID_STATE_TRANSITION',
      `Lô ${rows.map((r) => r.code).join(', ')} đang có hàng trên đường điều chuyển — nhận xong rồi mới ${what}`,
      { batches: rows.map((r) => r.code) },
    );
}

export interface CostPosting {
  batchId: string;
  /** thay đổi tổng giá trị của lô (tiền hàng + chi phí nhập) do thao tác này; 0 = chỉ chỉnh lại giá trị tồn (hàng trả) */
  delta: bigint;
  /** chỉ chỉnh các vị trí này (bỏ trống = mọi vị trí có tồn hoặc còn giá trị — đã kiểm không có hàng đang vận chuyển) */
  locationIds?: string[];
  /** vị trí ghi phần giá trị rời tồn kho (thường là nơi nhận của phiếu nhập / nơi trả) */
  expenseLocationId: string;
  sourceType: string;
  sourceId: string;
  sourceLineId?: string | null;
  adjustReason: string;
  expenseReason: string;
  createdBy: string;
}

/**
 * Ghi thay đổi giá trị lô vào sổ kho (ADR-005, CP05 §8 — tách phần chênh): giá trị tồn của mỗi (vị trí, lô) được đưa về
 * đúng `giá lô hiện tại × lượng tồn ÷ lượng nhập` bằng `COST_ADJUST` (khối lượng 0); phần còn lại của `delta` — thuộc
 * hàng đã bán / xuất / trả — ghi `COST_EXPENSE` (vào giá vốn / chi phí ngày ghi nhận, không nằm trên tồn kho).
 * Gọi SAU khi đã cập nhật giá / chi phí của lô và đã khóa lô (FOR UPDATE). Lô chờ giá ⇒ không ghi gì (khi nhập giá sẽ
 * ghi một lần). Phát sinh chèn theo vị trí tăng dần (một lô) — giữ thứ tự khóa số dư (ERD §6.2); khối lượng 0 không chạm
 * số dư.
 */
export async function postCostChange(db: Db, c: CostPosting): Promise<{ adjusted: bigint; expensed: bigint }> {
  const b = await db.inventoryBatch.findUniqueOrThrow({
    where: { id: c.batchId },
    select: {
      skuId: true,
      invoiceAmount: true,
      landedExtraAmount: true,
      qtyInG: true,
      qtyInUnits: true,
      sku: { select: { saleUnitType: true } },
    },
  });
  if (b.invoiceAmount == null) return { adjusted: 0n, expensed: 0n };
  const only = c.locationIds ? { locationId: { in: c.locationIds } } : {};
  const bal = await db.stockBalance.findMany({
    where: { batchId: c.batchId, ...only },
    select: { locationId: true, onHandG: true, onHandUnits: true },
  });
  const val = await db.stockMovement.groupBy({
    by: ['locationId'],
    where: { batchId: c.batchId, movementType: { not: 'COST_EXPENSE' }, ...only },
    _sum: { costAmount: true },
  });
  const locs = [...new Set([...bal.map((x) => x.locationId), ...val.map((x) => x.locationId)])].sort();
  const today = new Date(vnDay());
  const base = {
    businessDate: today,
    batchId: c.batchId,
    skuId: b.skuId,
    qtyG: 0n,
    qtyUnits: 0,
    sourceType: c.sourceType,
    sourceId: c.sourceId,
    sourceLineId: c.sourceLineId ?? null,
    createdBy: c.createdBy,
  } satisfies Partial<Prisma.StockMovementUncheckedCreateInput>;
  let adjusted = 0n;
  for (const loc of locs) {
    const s = bal.find((x) => x.locationId === loc);
    const target = batchValue(b, b.sku.saleUnitType, s?.onHandG ?? 0n, s?.onHandUnits ?? 0) ?? 0n;
    const cur = val.find((x) => x.locationId === loc)?._sum.costAmount ?? 0n;
    const diff = target - cur;
    if (diff === 0n) continue;
    adjusted += diff;
    await db.stockMovement.create({
      data: {
        ...base,
        id: uuidv7(),
        locationId: loc,
        movementType: 'COST_ADJUST',
        costAmount: diff,
        reasonCode: c.adjustReason,
      },
    });
  }
  const expensed = c.delta - adjusted;
  if (expensed !== 0n)
    await db.stockMovement.create({
      data: {
        ...base,
        id: uuidv7(),
        locationId: c.expenseLocationId,
        movementType: 'COST_EXPENSE',
        costAmount: expensed,
        reasonCode: c.expenseReason,
      },
    });
  return { adjusted, expensed };
}

/**
 * Sau khi hủy chứng từ bằng bút toán đảo (đảo theo giá vốn LÚC GHI GỐC): nếu giá lô đã đổi giữa chừng (sửa giá, chi phí
 * đến muộn, đảo chi phí), giá trị tồn ở các vị trí bị ảnh hưởng lệch giá lô hiện tại ⇒ đưa về đúng, phần chênh vào giá vốn
 * / chi phí (review database CP06 lát 6 — Q1). Bỏ qua vị trí đang vận chuyển (nhận / hủy dùng giá trị lúc xuất). Nguồn
 * riêng mỗi lần (`cost_revalue`) — không đụng chỉ mục "mỗi dòng nguồn một phát sinh" của chứng từ gốc.
 */
export async function revalueAfterCancel(
  db: Db,
  touched: { locationId: string; batchId: string }[],
  createdBy: string,
  reason: string,
) {
  if (!touched.length) return;
  const locIds = [...new Set(touched.map((t) => t.locationId))];
  const transit = new Set(
    (await db.location.findMany({ where: { id: { in: locIds }, type: 'IN_TRANSIT' }, select: { id: true } })).map(
      (l) => l.id,
    ),
  );
  const byBatch = new Map<string, string[]>();
  for (const t of touched) {
    if (transit.has(t.locationId)) continue;
    const l = byBatch.get(t.batchId) ?? [];
    if (!l.includes(t.locationId)) l.push(t.locationId);
    byBatch.set(t.batchId, l);
  }
  for (const [batchId, locs] of [...byBatch].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const sorted = [...locs].sort();
    await postCostChange(db, {
      batchId,
      delta: 0n,
      locationIds: sorted,
      expenseLocationId: sorted[0] as string,
      sourceType: 'cost_revalue',
      sourceId: uuidv7(),
      adjustReason: reason,
      expenseReason: reason,
      createdBy,
    });
  }
}
