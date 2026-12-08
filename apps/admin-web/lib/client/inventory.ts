import { grams } from './purchasing';
import type { SaleUnitType, UserRef } from './types';

/** CP06 lát 7 — kiểu dữ liệu + chữ hiển thị của sổ kho (không viết tắt — bảng thuật ngữ giao diện) */

export interface LocRef {
  id: string;
  code: string;
  name: string;
  store_id: string | null;
  warehouse_id: string | null;
}
export interface SkuRef {
  id: string;
  sku_code: string;
  name: string;
  sale_unit_type: SaleUnitType;
}
export interface BatchRef {
  id: string;
  code: string;
  expiry_date: string | null;
}
export interface Photo {
  file_id: string;
  line_id: string | null;
  captured_at: string | null;
  /** phiếu nhận: GOODS = ảnh thùng hàng, DOCUMENT = ảnh chứng từ giao */
  role?: 'GOODS' | 'DOCUMENT';
}

export interface StockRow {
  location: LocRef & { type: string };
  batch: BatchRef & { status: string };
  sku: SkuRef;
  /** null khi blind_count */
  on_hand_g: number | null;
  on_hand_units: number | null;
  /** lô đang trên phiếu kiểm mù còn mở, người xem không duyệt kiểm kê được ⇒ ẩn số tồn */
  blind_count?: boolean;
  value?: number | null;
}

export type TransferStatus = 'DRAFT' | 'PICKING' | 'IN_TRANSIT' | 'RECEIVED' | 'CLOSED' | 'CANCELLED';
export const TRANSFER_STATUS_VI: Record<TransferStatus, string> = {
  DRAFT: 'Phiếu tạm',
  PICKING: 'Đang soạn hàng',
  IN_TRANSIT: 'Đang vận chuyển',
  RECEIVED: 'Đã nhận',
  CLOSED: 'Đã đóng',
  CANCELLED: 'Đã hủy',
};
export interface TransferLine {
  id: string;
  line_no: number;
  batch: BatchRef;
  sku: SkuRef;
  requested_g: number;
  requested_units: number;
  shipped_g: number | null;
  shipped_units: number | null;
  received_g: number | null;
  received_units: number | null;
  variance_reason: string | null;
}
export interface Transfer {
  id: string;
  code: string;
  status: TransferStatus;
  version: number;
  from_location: LocRef;
  to_location: LocRef;
  note: string | null;
  expected_at: string | null;
  overdue: boolean;
  created_by: UserRef;
  created_at: string;
  shipped_at: string | null;
  received_at: string | null;
  closed_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  photos?: Photo[];
  lines: TransferLine[];
}

export type ApprovalStatus = 'DRAFT' | 'PENDING_APPROVAL' | 'COMPLETED' | 'CANCELLED';
export const APPROVAL_STATUS_VI: Record<ApprovalStatus, string> = {
  DRAFT: 'Phiếu tạm',
  PENDING_APPROVAL: 'Chờ duyệt',
  COMPLETED: 'Hoàn thành',
  CANCELLED: 'Đã hủy',
};

export interface StocktakeLine {
  id: string;
  batch: BatchRef;
  sku: SkuRef;
  book_g: number | null;
  book_units: number | null;
  counted_g: number | null;
  counted_units: number | null;
  spoiled_g: number;
  spoiled_units: number;
  variance_g: number | null;
  variance_units: number | null;
  variance_value: number | null;
  within_norm: boolean | null;
  explanation: string | null;
  counted_at: string | null;
  group: string;
}
export interface Stocktake {
  id: string;
  code: string;
  status: ApprovalStatus;
  version: number;
  location: LocRef;
  blind: boolean;
  can_see_book: boolean;
  note: string | null;
  variance_value: number | null;
  variance_bp: number | null;
  created_by: UserRef;
  created_at: string;
  submitted_at: string | null;
  approved_by: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  /** đếm mù (không thấy tồn sổ) ⇒ khớp / lệch là null */
  summary: { all: number; matched: number | null; variance: number | null; uncounted: number };
  spoilages: { id: string; code: string; status: ApprovalStatus }[];
  lines?: StocktakeLine[];
}

export interface StockLogLine {
  id: string;
  batch: BatchRef;
  sku: SkuRef;
  qty_g: number;
  qty_units: number;
  value_amount: number | null;
}
export interface StockLog {
  id: string;
  code: string;
  status: ApprovalStatus;
  version: number;
  location: LocRef;
  reason: string;
  note: string | null;
  recipient: string | null;
  total_value: number | null;
  stocktake: { id: string; code: string } | null;
  created_by: UserRef;
  created_at: string;
  submitted_at: string | null;
  approved_by: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  photos: Photo[];
  line_count?: number;
  lines?: StockLogLine[];
}

/** lý do hủy (danh mục SPOILAGE — 0009_catalog) */
export const SPOILAGE_REASON_VI: Record<string, string> = {
  DAMAGED_TRANSPORT: 'Dập khi vận chuyển',
  OVERRIPE: 'Chín quá',
  ROTTEN: 'Hỏng / thối',
  EXPIRED: 'Hết hạn',
  SUPPLIER_DEFECT: 'Lỗi từ nhà cung cấp',
  OTHER: 'Khác',
};
/** mục đích dùng nội bộ (internal-uses.service.ts) */
export const INTERNAL_USE_PURPOSE_VI: Record<string, string> = {
  DISPLAY: 'Trưng bày / trang trí',
  PARTNER_GIFT: 'Biếu tặng đối tác',
  STAFF_USE: 'Nhân viên dùng',
  PHOTO_SAMPLE: 'Làm mẫu chụp ảnh',
  OTHER: 'Khác',
};

/** lượng hiển thị: gam (kg) và / hoặc số đơn vị */
export function qty(g: number | null | undefined, u: number | null | undefined): string {
  const parts: string[] = [];
  if (g) parts.push(grams(g));
  if (u) parts.push(`${u.toLocaleString('vi-VN')} đơn vị`);
  if (parts.length) return parts.join(' · ');
  return g === null && u === null ? '—' : '0';
}

/**
 * Chiều số lượng theo kiểu bán (như máy chủ và ứng dụng nhân viên): hàng cân / gói cân ⇒ chỉ gam; hàng cân theo quả ⇒ gam +
 * số quả; hàng đếm ⇒ chỉ số đơn vị. Chưa biết kiểu ⇒ hiện cả hai.
 */
export function qtyDims(t: SaleUnitType | undefined): { g: boolean; u: boolean } {
  if (!t) return { g: true, u: true };
  if (t === 'WEIGHT' || t === 'PACK_VARIABLE') return { g: true, u: false };
  if (t === 'PIECE_BY_WEIGHT') return { g: true, u: true };
  return { g: false, u: true };
}

export function locLabel(l: { code: string; name: string }): string {
  return `${l.code} — ${l.name}`;
}
