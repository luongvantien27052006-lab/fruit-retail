/**
 * Gọi BFF từ trình duyệt. Token KHÔNG có ở đây (cookie HttpOnly); chỉ đọc cookie CSRF để gửi double-submit.
 * 401 ⇒ về /login. 403 STEP_UP_REQUIRED ⇒ hỏi mã 2FA (StepUpProvider) rồi gọi lại MỘT lần cùng Idempotency-Key.
 */
export interface ApiError {
  status: number;
  code: string;
  message: string;
  details?: unknown;
}

export class ApiFailure extends Error {
  constructor(readonly error: ApiError) {
    super(error.message);
  }
}

type StepUpPrompt = () => Promise<boolean>;
let stepUpPrompt: StepUpPrompt | null = null;
export function registerStepUp(fn: StepUpPrompt | null): void {
  stepUpPrompt = fn;
}

function csrf(): string {
  const m = document.cookie.split('; ').find((c) => c.startsWith('__Host-fa_csrf='));
  return m ? decodeURIComponent(m.slice('__Host-fa_csrf='.length)) : '';
}

function newKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...b))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function raw(url: string, method: string, body: unknown, key: string | undefined): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (method !== 'GET') headers['x-csrf-token'] = csrf();
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (key) headers['idempotency-key'] = key;
  return fetch(url, {
    method,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function parse(r: Response): Promise<unknown> {
  if (r.status === 204) return null;
  const t = await r.text();
  try {
    return t ? JSON.parse(t) : null;
  } catch {
    return null;
  }
}

function toError(status: number, b: unknown): ApiError {
  const o = (b && typeof b === 'object' ? b : {}) as Record<string, unknown>;
  return {
    status,
    code: typeof o['code'] === 'string' ? o['code'] : 'INTERNAL_ERROR',
    message: typeof o['message'] === 'string' ? o['message'] : 'Có lỗi xảy ra — thử lại',
    details: o['details'],
  };
}

/** Gọi /bff/<url>. `path` dạng "/api/admin/staff" hoặc "/auth/login". */
export async function bff<T = unknown>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const url = `/bff${path}`;
  const key = method === 'POST' || method === 'DELETE' || method === 'PATCH' || method === 'PUT' ? newKey() : undefined;
  let r = await raw(url, method, method === 'GET' || method === 'DELETE' ? undefined : (body ?? {}), key);
  let b = await parse(r);
  if (r.status === 403 && toError(r.status, b).code === 'STEP_UP_REQUIRED' && stepUpPrompt) {
    if (await stepUpPrompt()) {
      r = await raw(url, method, method === 'GET' || method === 'DELETE' ? undefined : (body ?? {}), key);
      b = await parse(r);
    }
  }
  // CHỈ phiên thật sự chết (BFF gắn x-session-ended) mới về /login — 401 OTP_INVALID (sai mã step-up / 2FA confirm) là
  // lỗi nhập, phải hiện tại chỗ (review react 8b lần 1)
  if (r.headers.get('x-session-ended') === '1') {
    window.location.assign('/login');
    throw new ApiFailure(toError(401, b));
  }
  if (!r.ok) throw new ApiFailure(toError(r.status, b));
  return b as T;
}

const FIELD_VI: Record<string, string> = {
  reason: 'lý do (3–500 ký tự)',
  name: 'tên',
  email: 'email',
  pairing_code: 'mã ghép',
  store_id: 'mã cửa hàng',
  warehouse_id: 'mã kho',
  staff_code: 'mã nhân viên',
  full_name: 'họ tên',
  pin: 'mã số cá nhân',
  viewer_profile_id: 'hồ sơ xem',
  new_password: 'mật khẩu mới',
  current_password: 'mật khẩu hiện tại',
  code: 'mã',
};

/**
 * Tên tiếng Việt của trường dữ liệu danh mục / tổ chức / nhà cung cấp (báo cáo nhập Excel, ô nhập sai) — không hiện khóa
 * code (`scale_plu`…) cho người dùng (Tiến 2026-11-30).
 */
export const DATA_FIELD_VI: Readonly<Record<string, string>> = {
  category: 'Danh mục',
  product: 'Sản phẩm',
  sku_code: 'Mã mặt hàng',
  sku_id: 'Mặt hàng',
  sale_unit_type: 'Kiểu bán',
  retail_price: 'Giá lẻ',
  std_weight_g: 'Khối lượng chuẩn (gam)',
  weight_min_g: 'Khối lượng tối thiểu (gam)',
  weight_max_g: 'Khối lượng tối đa (gam)',
  tare_g: 'Bì (gam)',
  scale_plu: 'Mã cân',
  sold_by_scale: 'Bán qua cân',
  barcode: 'Mã vạch',
  shelf_life_days: 'Hạn dùng (ngày)',
  has_ripeness: 'Theo dõi độ chín',
  is_high_value: 'Hàng giá trị cao',
  cold_required: 'Cần giữ lạnh',
  alert_days_before_expiry: 'Cảnh báo trước hạn (ngày)',
  stop_app_days_before_expiry: 'Ngừng bán qua ứng dụng trước hạn (ngày)',
  shrink_norm_bps_week: 'Định mức hao hụt (phần vạn mỗi tuần)',
  storage_note: 'Ghi chú bảo quản',
  fixed_g: 'Khối lượng cố định (gam)',
  factor_g: 'Quy đổi (gam)',
  factor_units: 'Quy đổi (số đơn vị)',
  unit_code: 'Đơn vị',
  price: 'Giá',
  global: 'Giá chung',
  type: 'Loại',
  contact_name: 'Người liên hệ',
  phone: 'Số điện thoại',
  bank_name: 'Ngân hàng',
  account_number: 'Số tài khoản',
  account_holder: 'Chủ tài khoản',
  payment_terms_days: 'Kỳ hạn thanh toán (ngày)',
  note: 'Ghi chú',
  address: 'Địa chỉ',
  lat: 'Vĩ độ',
  lng: 'Kinh độ',
  opening_hours: 'Giờ mở cửa',
  app_capacity_per_hour: 'Năng lực đơn qua ứng dụng mỗi giờ',
  pattern: 'Mẫu',
  priority: 'Thứ tự ưu tiên',
  privacy_url: 'Chính sách riêng tư',
  primary_color: 'Màu chính',
  hotline: 'Số đường dây nóng',
  sort: 'Thứ tự',
  bytes: 'Dung lượng file',
  mime: 'Loại file',
  code: 'Mã',
  name: 'Tên',
};

/** Tên cột riêng theo loại file nhập (mã / tên khác nhau giữa mặt hàng và nhà cung cấp). */
const IMPORT_FIELD_VI: Readonly<Record<'CATALOG' | 'SUPPLIER', Readonly<Record<string, string>>>> = {
  CATALOG: { name: 'Tên mặt hàng' },
  SUPPLIER: { code: 'Mã nhà cung cấp', name: 'Tên nhà cung cấp', type: 'Loại nhà cung cấp' },
};

/**
 * Tên trường cho người dùng (đầu câu / ô bảng — viết hoa đầu); `importType` ⇒ tên cột đúng loại file nhập. Không có trong
 * bảng ⇒ chữ chung (không lộ khóa code).
 */
export const fieldLabel = (k: string, importType?: 'CATALOG' | 'SUPPLIER'): string =>
  (importType ? IMPORT_FIELD_VI[importType][k] : undefined) ?? DATA_FIELD_VI[k] ?? 'Dữ liệu khác';

/** tên trường đứng giữa câu (sau dấu hai chấm) — viết thường đầu thống nhất */
const inSentence = (f: string) => {
  const t = FIELD_VI[f] ?? DATA_FIELD_VI[f] ?? 'dữ liệu khác';
  return t.charAt(0).toLowerCase() + t.slice(1);
};

/** Thông điệp cho người dùng; lỗi dữ liệu (400) nêu rõ trường sai thay vì câu chung chung (review cổng CP03). */
export function errorText(e: unknown): string {
  if (!(e instanceof ApiFailure)) return 'Không kết nối được — thử lại';
  const d = e.error.details as { field?: unknown; issues?: { path?: unknown }[] } | undefined;
  if (e.error.code === 'INVALID_REQUEST' && d) {
    // details.field đi kèm thông điệp đã cụ thể (vd "Mật khẩu mới phải khác…") ⇒ chỉ nối tên trường cho câu chung (issues)
    const fields = (Array.isArray(d.issues) ? d.issues.map((i) => String(i.path ?? '')) : [])
      .map((f) => f.split('.').pop() ?? f)
      .filter((f, i, a) => f && a.indexOf(f) === i);
    if (fields.length) return `${e.error.message}: ${fields.map(inSentence).join(', ')}`;
  }
  return e.error.message;
}

/** Hỏi lý do bằng prompt và kiểm độ dài TRƯỚC khi gửi (3–500 ký tự). Hủy / sai ⇒ null. */
export function askReason(label = 'Lý do (ít nhất 3 ký tự):'): string | null {
  const r = window.prompt(label);
  if (r === null) return null;
  const t = r.trim();
  if (t.length < 3 || t.length > 500) {
    window.alert('Lý do phải từ 3 đến 500 ký tự.');
    return null;
  }
  return t;
}

export interface UploadedFile {
  id: string;
  status: 'READY' | 'REJECTED';
  reject_reason: string | null;
  bytes: number | null;
}

/** Tải file lên qua BFF (/bff/upload — BFF presign + PUT lên kho + complete). File bị từ chối ⇒ ApiFailure. */
export async function uploadFile(kind: 'IMPORT_XLSX' | 'BRAND_LOGO', file: File): Promise<UploadedFile> {
  const r = await fetch(`/bff/upload?kind=${kind}`, {
    method: 'POST',
    headers: {
      'content-type': file.type || 'application/octet-stream',
      'x-csrf-token': csrf(),
      accept: 'application/json',
    },
    credentials: 'same-origin',
    cache: 'no-store',
    body: file,
  });
  const b = await parse(r);
  if (r.headers.get('x-session-ended') === '1') {
    window.location.assign('/login');
    throw new ApiFailure(toError(401, b));
  }
  if (!r.ok) throw new ApiFailure(toError(r.status, b));
  const f = b as UploadedFile;
  if (f.status !== 'READY')
    throw new ApiFailure({
      status: 422,
      code: 'FILE_REJECTED',
      message: `File bị từ chối (${f.reject_reason ?? 'không rõ'}) — kiểm tra đúng định dạng`,
    });
  return f;
}

/** Tải một file nhị phân từ BFF rồi lưu bằng thẻ <a download> (lỗi hiện tại chỗ thay vì mở trang JSON). */
export async function downloadBlob(path: string, filename: string): Promise<void> {
  const r = await fetch(`/bff${path}`, { credentials: 'same-origin', cache: 'no-store' });
  if (r.headers.get('x-session-ended') === '1') {
    window.location.assign('/login');
    throw new ApiFailure(toError(401, null));
  }
  if (!r.ok) throw new ApiFailure(toError(r.status, await parse(r)));
  const url = URL.createObjectURL(await r.blob());
  try {
    saveUrl(url, filename);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

/** Mở URL tải (presigned 60 s của kho file) — CHỈ http(s) (không bao giờ javascript:/data:). */
export function saveUrl(url: string, filename?: string): void {
  if (!/^(https?:|blob:)/i.test(url))
    throw new ApiFailure({ status: 502, code: 'INTERNAL_ERROR', message: 'Đường dẫn tải không hợp lệ' });
  const a = document.createElement('a');
  a.href = url;
  if (filename) a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Mã CSRF hiện tại (cho form POST vào iframe tem). */
export function csrfToken(): string {
  return csrf();
}
