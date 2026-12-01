import type { Tx } from '../common/audit-outbox.service';
import { findSqlState, isDbError } from '../common/db-errors';
import { AppError } from '../common/errors';

/** Ngày làm việc theo giờ Việt Nam (YYYY-MM-DD) — mã chứng từ / lô và `business_date` của sổ kho. */
export function vnDay(d: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(d);
}

/** Cộng ngày trên chuỗi YYYY-MM-DD (lịch, không lệch múi giờ). */
export function addDays(day: string, n: number): string {
  const t = new Date(`${day}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/**
 * Cấp `count` số liên tiếp của bộ đếm (scope, ngày) — trả mã `{scope}{yyMMdd}-{số}` (NC-35). Upsert một câu ⇒ khóa dòng
 * bộ đếm tới hết transaction; ERD §6.2: `code_sequences` khóa CUỐI. Ngoại lệ có chủ đích: hoàn thành phiếu nhận cấp mã lô
 * TRƯỚC khi chèn phát sinh — số dư của lô MỚI chưa ai giữ được nên không thể vòng chờ.
 */
export async function nextCodes(tx: Tx['tx'], scope: string, count: number, day = vnDay()): Promise<string[]> {
  if (count <= 0) return [];
  const rows = await tx.$queryRaw<{ first: number }[]>`
    INSERT INTO core.code_sequences (scope, day, next) VALUES (${scope}, ${day}::date, ${count + 1})
    ON CONFLICT (scope, day) DO UPDATE SET next = core.code_sequences.next + ${count}
    RETURNING next - ${count} AS first`;
  const first = Number(rows[0]?.first);
  const ymd = day.slice(2).replaceAll('-', '');
  return Array.from({ length: count }, (_, i) => `${scope}${ymd}-${first + i}`);
}

/** Lỗi ràng buộc kho do trigger báo (kho tổng âm) ⇒ 422 thiếu hàng; lỗi khác để bộ lọc chung xử lý. */
export async function purchasingWrite<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    // thông điệp RAISE nằm ở message (pg) hoặc meta.driverAdapterError (Prisma adapter)
    const text = isDbError(e)
      ? `${String((e as Error).message)} ${JSON.stringify((e as { meta?: unknown }).meta ?? null)}`
      : '';
    if (findSqlState(e) === '23514' && /kho tổng không được âm/.test(text)) {
      throw new AppError('STOCK_INSUFFICIENT', 'Kho tổng không đủ hàng của lô để ghi phát sinh này');
    }
    throw e;
  }
}
