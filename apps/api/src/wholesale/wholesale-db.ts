import { dbErrorDetails, findSqlState, isDbError } from '../common/db-errors';
import { AppError } from '../common/errors';
import type { Tx } from '../common/audit-outbox.service';

/** Thông điệp RAISE do dự án viết trong trigger bán sỉ (0018) — không chứa dữ liệu người dùng. */
const OWN_RAISE = /^wholesale_[a-z_]+: (.+)$/;

function originalMessage(err: unknown): string | undefined {
  const m = (err as { meta?: { driverAdapterError?: { cause?: { originalMessage?: unknown } } } }).meta
    ?.driverAdapterError?.cause?.originalMessage;
  if (typeof m === 'string') return m;
  const plain = (err as { message?: unknown }).message;
  return typeof plain === 'string' ? plain : undefined;
}

/**
 * Lỗi DB của thao tác bán sỉ ⇒ mã nghiệp vụ: trùng (23505 / P2002) ⇒ 409; CHECK / trigger (23514) ⇒ 400 kèm thông điệp
 * tiếng Việt của trigger (bỏ tiền tố tên bảng) hoặc tên ràng buộc. Tầng dịch vụ kiểm trước — đây là lưới an toàn.
 */
export function wholesaleDbError(err: unknown): unknown {
  if (!isDbError(err)) return err;
  const s = findSqlState(err);
  const code = (err as { code?: unknown }).code;
  if (s === '23505' || code === 'P2002')
    return new AppError('VERSION_CONFLICT', 'Dữ liệu trùng với bản ghi đã có', { reason: 'UNIQUE' });
  if (s === '23503')
    return new AppError('INVALID_REQUEST', 'Dữ liệu liên quan không tồn tại hoặc đang được dùng', {
      reason: 'FOREIGN_KEY',
    });
  if (s === '23514') {
    const msg = originalMessage(err) ?? '';
    const own = OWN_RAISE.exec(msg.split('\n')[0] ?? '');
    const d = dbErrorDetails(err);
    const check = msg.match(/violates check constraint "([a-z0-9_]+)"/)?.[1];
    const constraint = typeof d['constraint'] === 'string' ? d['constraint'] : check;
    return new AppError(
      'INVALID_REQUEST',
      own?.[1] ? own[1].charAt(0).toUpperCase() + own[1].slice(1) : 'Dữ liệu không hợp lệ',
      constraint ? { constraint } : {},
    );
  }
  return err;
}

export async function wholesaleWrite<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw wholesaleDbError(e);
  }
}

/** Số thứ tự không theo ngày (mã khách KS{n}, bảng giá BGS{n}) — bộ đếm `code_sequences` ngày cố định; khóa CUỐI (ERD §6.2). */
export async function nextSerial(tx: Tx['tx'], scope: 'KS' | 'BGS'): Promise<string> {
  const rows = await wholesaleWrite(
    () => tx.$queryRaw<{ n: number }[]>`
    INSERT INTO core.code_sequences (scope, day, next) VALUES (${scope}, '2000-01-01'::date, 2)
    ON CONFLICT (scope, day) DO UPDATE SET next = core.code_sequences.next + 1
    RETURNING next - 1 AS n`,
  );
  return `${scope}${String(Number(rows[0]?.n)).padStart(4, '0')}`;
}

export const invalid = (message: string, details: Record<string, unknown> = {}) =>
  new AppError('INVALID_REQUEST', message, details);
export const notFound = (message: string) => new AppError('RESOURCE_NOT_FOUND', message);
export const versionConflict = (current: number) =>
  new AppError('VERSION_CONFLICT', 'Dữ liệu vừa được người khác sửa — tải lại rồi thử lại', {
    reason: 'VERSION',
    current_version: current,
  });

export const isoDate = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
