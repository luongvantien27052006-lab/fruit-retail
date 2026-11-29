/**
 * Tên tiếng Việt của trường dữ liệu cho thông báo người dùng thấy — KHÔNG hiện khóa code (`scale_plu`, `sku_code`…) trong
 * câu báo lỗi (Tiến 2026-11-30, docs/ux/thuat-ngu-giao-dien.md). `details.field` vẫn giữ khóa để client định vị ô.
 */
export const FIELD_VI: Readonly<Record<string, string>> = {
  sku_code: 'mã mặt hàng',
  scale_plu: 'mã cân',
  barcode: 'mã vạch',
  name: 'tên',
  code: 'mã',
  priority: 'thứ tự ưu tiên',
  category: 'danh mục',
  product: 'sản phẩm',
  sale_unit_type: 'kiểu bán',
  retail_price: 'giá lẻ',
  std_weight_g: 'khối lượng chuẩn (gam)',
  weight_min_g: 'khối lượng tối thiểu (gam)',
  weight_max_g: 'khối lượng tối đa (gam)',
  tare_g: 'bì (gam)',
  fixed_g: 'khối lượng cố định (gam)',
  factor_g: 'quy đổi (gam)',
  factor_units: 'quy đổi (số đơn vị)',
  shelf_life_days: 'hạn dùng (ngày)',
  sold_by_scale: 'bán qua cân',
  phone: 'số điện thoại',
  account_number: 'số tài khoản',
  account_holder: 'chủ tài khoản',
  payment_terms_days: 'kỳ hạn thanh toán (ngày)',
  pattern: 'mẫu',
};

/** tên tiếng Việt của một trường; không có trong bảng ⇒ "dữ liệu" (không lộ khóa code) */
export const fieldVi = (k: string): string => FIELD_VI[k] ?? 'dữ liệu';
