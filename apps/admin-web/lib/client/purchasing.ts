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

/** 14620 ⇒ "14,62 kg"; dưới 1 kg ⇒ "620 gam" */
export function grams(g: number | null | undefined): string {
  if (g === null || g === undefined) return '—';
  return Math.abs(g) >= 1000 ? `${(g / 1000).toLocaleString('vi-VN', { maximumFractionDigits: 3 })} kg` : `${g} gam`;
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
