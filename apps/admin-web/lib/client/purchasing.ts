import { ApiFailure } from './api';
import type { AllocationMethod, BatchStatus, DocumentStatus, QcResult } from './types';

/** Chữ hiển thị đầy đủ (không viết tắt — quy tắc của Tiến 2026-11-30) */
export const DOC_STATUS_VI: Record<DocumentStatus, string> = {
  DRAFT: 'Phiếu tạm',
  COMPLETED: 'Hoàn thành',
  CANCELLED: 'Đã hủy',
};
export const QC_VI: Record<QcResult, string> = {
  PASS: 'Đạt hết',
  PARTIAL: 'Đạt một phần',
  FAIL: 'Không đạt',
};
export const BATCH_STATUS_VI: Record<BatchStatus, string> = {
  ACTIVE: 'Đang bán',
  PENDING_COST: 'Chờ giá',
  DEPLETED: 'Hết hàng',
  WRITTEN_OFF: 'Đã hủy hàng',
};
export const METHOD_VI: Record<AllocationMethod, string> = {
  NET_WEIGHT: 'Theo khối lượng tịnh',
  VALUE: 'Theo giá trị hàng',
  CONTAINERS: 'Theo số thùng',
  EQUAL: 'Chia đều theo dòng',
  MANUAL: 'Chỉ định tay',
};
export const PAYER_VI = { SUPPLIER: 'Nhà cung cấp thu (cộng nợ nhà cung cấp)', OTHER: 'Trả bên khác' } as const;

/** 14620 ⇒ "14,62 ki-lô-gam"; dưới 1 ki-lô-gam ⇒ "620 gam" */
export function grams(g: number | null | undefined): string {
  if (g === null || g === undefined) return '—';
  return Math.abs(g) >= 1000 ? `${(g / 1000).toLocaleString('vi-VN', { maximumFractionDigits: 3 })} ki-lô-gam` : `${g} gam`;
}
/** 731000 ⇒ "731.000 đ" */
export function vnd(v: number | null | undefined): string {
  return v === null || v === undefined ? '—' : `${v.toLocaleString('vi-VN')} đ`;
}
/** "2026-12-02" ⇒ "02/12/2026" */
export function viDay(d: string | null | undefined): string {
  return d ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : '—';
}
/** id do máy khách sinh (chống ghi trùng khi bấm hai lần / gửi lại) */
export function newId(): string {
  return crypto.randomUUID();
}

/**
 * 409 VERSION_CONFLICT (người khác vừa sửa — ví dụ kho và văn phòng cùng mở một phiếu) ⇒ tải lại dữ liệu mới nhất rồi báo
 * để người dùng kiểm và làm lại (như màn mặt hàng CP04).
 */
export async function reloadOnConflict<T>(fn: () => Promise<T>, reload: () => Promise<void>): Promise<T> {
  try {
    return await fn();
  } catch (x) {
    if (x instanceof ApiFailure && x.error.code === 'VERSION_CONFLICT') {
      await reload().catch(() => undefined);
      throw new ApiFailure({
        ...x.error,
        message: `${x.error.message} — đã tải lại dữ liệu mới nhất, kiểm rồi làm lại`,
      });
    }
    throw x;
  }
}

/** số nguyên từ ô nhập: '' ⇒ undefined; sai ⇒ NaN. `money`: cho phép dấu chấm / cách phân tách hàng nghìn (52.000) */
export function intField(v: FormDataEntryValue | null, money = false): number | undefined {
  const s = String(v ?? '')
    .trim()
    .replace(money ? /[.\s]/g : /\s/g, '');
  if (!s) return undefined;
  return /^\d+$/.test(s) ? Number(s) : NaN;
}
