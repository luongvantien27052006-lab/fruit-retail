import ExcelJS from 'exceljs';
import { z } from 'zod';
import { SALE_TYPE_VI } from '../catalog/catalog-rules';
import { optText, text } from '../org/org-fields';
import { SUPPLIER_TYPE_VI } from '../org/suppliers.service';
import type { Cell } from './xlsx-safe';

export type ImportType = 'CATALOG' | 'SUPPLIER';

export interface Column {
  key: string;
  label: string;
  required: boolean;
  hint: string;
}

/** Cột file nhập danh mục — mỗi dòng một SKU (danh mục / sản phẩm tạo nếu chưa có). */
export const CATALOG_COLUMNS: readonly Column[] = [
  {
    key: 'category',
    label: 'Danh mục',
    required: true,
    hint: 'Đường dẫn cây, cách nhau bằng " > " — ví dụ "Trái cây > Cam"',
  },
  { key: 'product', label: 'Sản phẩm', required: true, hint: 'Tên sản phẩm trong danh mục — ví dụ "Cam sành"' },
  { key: 'sku_code', label: 'Mã mặt hàng', required: true, hint: 'Chữ HOA/số/_.- (tối đa 32), duy nhất' },
  { key: 'name', label: 'Tên mặt hàng', required: true, hint: 'Tên hiển thị khi bán' },
  { key: 'sale_unit_type', label: 'Kiểu bán', required: true, hint: Object.values(SALE_TYPE_VI).join(' / ') },
  {
    key: 'retail_price',
    label: 'Giá lẻ (đồng)',
    required: false,
    hint: 'Số nguyên đồng; hàng cân / quả cân / gói cân: giá mỗi kg; kiểu khác: giá mỗi đơn vị',
  },
  { key: 'std_weight_g', label: 'Khối lượng chuẩn (gam)', required: false, hint: 'Bắt buộc với quả cân / gói cố định' },
  { key: 'weight_min_g', label: 'Khối lượng tối thiểu (gam)', required: false, hint: '' },
  { key: 'weight_max_g', label: 'Khối lượng tối đa (gam)', required: false, hint: '' },
  { key: 'tare_g', label: 'Bì (gam)', required: false, hint: '' },
  { key: 'scale_plu', label: 'Mã cân', required: false, hint: '5 chữ số, duy nhất' },
  { key: 'sold_by_scale', label: 'Bán qua cân', required: false, hint: 'có / không' },
  { key: 'barcode', label: 'Mã vạch', required: false, hint: 'Mã vạch đơn vị gốc, duy nhất' },
  { key: 'shelf_life_days', label: 'Hạn dùng (ngày)', required: false, hint: '' },
  { key: 'has_ripeness', label: 'Theo dõi độ chín', required: false, hint: 'có / không' },
  { key: 'is_high_value', label: 'Hàng giá trị cao', required: false, hint: 'có / không' },
  { key: 'cold_required', label: 'Cần bảo quản lạnh', required: false, hint: 'có / không' },
];

/** Cột file nhập NCC — SĐT / số tài khoản được mã hóa khi lưu; báo cáo nhập KHÔNG nhắc lại giá trị này. */
export const SUPPLIER_COLUMNS: readonly Column[] = [
  { key: 'code', label: 'Mã nhà cung cấp', required: true, hint: 'Chữ HOA/số/_- (tối đa 32), duy nhất' },
  { key: 'name', label: 'Tên nhà cung cấp', required: true, hint: '' },
  { key: 'type', label: 'Loại', required: true, hint: Object.values(SUPPLIER_TYPE_VI).join(' / ') },
  { key: 'contact_name', label: 'Người liên hệ', required: false, hint: '' },
  { key: 'phone', label: 'Số điện thoại', required: false, hint: 'Số Việt Nam (di động / cố định)' },
  { key: 'bank_name', label: 'Ngân hàng', required: false, hint: '' },
  { key: 'account_number', label: 'Số tài khoản', required: false, hint: '6–20 chữ số; đi cùng chủ tài khoản' },
  { key: 'account_holder', label: 'Chủ tài khoản', required: false, hint: '' },
  { key: 'payment_terms_days', label: 'Kỳ hạn thanh toán (ngày)', required: false, hint: '0–365' },
  { key: 'note', label: 'Ghi chú', required: false, hint: '' },
];

export const columnsOf = (t: ImportType) => (t === 'CATALOG' ? CATALOG_COLUMNS : SUPPLIER_COLUMNS);

// ───────── chuyển ô ⇒ giá trị ─────────

/**
 * ô ⇒ chuỗi; ô trống / cột không có trong file ⇒ undefined (review TS lát 5 C1). Dấu `'` mà file XUẤT thêm trước = + - @
 * (chống chèn công thức) được bỏ khi nhập lại.
 */
const str = (v: Cell | undefined): string | undefined => {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  const t = v.trim();
  const s = /^'[=+\-@]/.test(t) ? t.slice(1) : t;
  return s === '' ? undefined : s;
};
/** lỗi dùng chung khi ô kiểu SỐ không chuyển an toàn được (số thập phân / vượt 2^53 / mất số 0 đầu) */
const NUMERIC = 'ô kiểu số không dùng được — định dạng cột là Chữ (Text) rồi nhập lại';
/** cột mã (số tài khoản, SĐT…): ô kiểu số luôn bị từ chối (Excel đã bỏ số 0 đầu / làm tròn số dài) */
const codeText = (v: unknown) => (typeof v === 'number' ? NUMERIC_MARK : str(v as Cell));
const NUMERIC_MARK = '\u0000numeric';
/** số nguyên: ô số phải là số nguyên an toàn; ô chữ chỉ bỏ dấu phân cách NGHÌN đúng mẫu (1.000 / 1,000 / 1 000) */
const toInt = (v: unknown): number | undefined | typeof Number.NaN => {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'number') return Number.isSafeInteger(v) ? v : Number.NaN;
  const s = str(v as Cell);
  if (s === undefined) return undefined;
  const d = /^-?\d{1,3}([.,\s]\d{3})+$/.test(s) ? s.replace(/[.,\s]/g, '') : s;
  return /^-?\d{1,15}$/.test(d) ? Number(d) : Number.NaN;
};
/** so tên không phân biệt hoa thường, khoảng trắng, dấu câu (giữ dấu tiếng Việt) */
const loose = (s: string) =>
  s
    .normalize('NFC') // chữ có dấu dạng tổ hợp (NFD) vẫn khớp
    .toLowerCase()
    .replace(/[\s()/.,·–-]+/g, '');
/**
 * Ô chọn giá trị (kiểu bán, loại nhà cung cấp): nhận TÊN TIẾNG VIỆT (đầy đủ hoặc phần trước ngoặc — "Bán cân") hoặc mã
 * cũ (`WEIGHT`). Không viết tắt trên file người dùng điền (Tiến 2026-11-30).
 */
function cellChoice<T extends string>(labels: Record<T, string>, what: string) {
  const codes = Object.keys(labels) as T[];
  const byName = new Map<string, T>();
  for (const c of codes) {
    byName.set(loose(labels[c]), c);
    byName.set(loose(labels[c].split(' (')[0] ?? labels[c]), c);
  }
  return z.preprocess(
    (v) => {
      const s = str(v as Cell);
      if (s === undefined) return undefined;
      const up = s.toUpperCase();
      if ((codes as string[]).includes(up)) return up;
      return byName.get(loose(s)) ?? s;
    },
    z.enum(codes as [T, ...T[]], { error: `${what}: chọn một trong ${codes.map((c) => labels[c]).join(' / ')}` }),
  );
}
const cellText = z.preprocess((v) => str(v as Cell), text(200));
const cellOptText = (max: number) => z.preprocess((v) => str(v as Cell) ?? null, optText(max));
const cellCode = (re: RegExp, msg: string) =>
  z.preprocess((v) => str(v as Cell)?.toUpperCase(), z.string().regex(re, msg));
/** số kiểu Việt Nam (20.000) trong câu báo lỗi */
const vnNum = (n: unknown) =>
  typeof n === 'number' || typeof n === 'bigint' ? Number(n).toLocaleString('vi-VN') : String(n);
const cellInt = (lo: number, hi: number) =>
  z.preprocess(
    toInt,
    z
      .number({ error: 'phải là số nguyên' })
      .int('phải là số nguyên')
      .min(lo, `phải từ ${vnNum(lo)} đến ${vnNum(hi)}`)
      .max(hi, `phải từ ${vnNum(lo)} đến ${vnNum(hi)}`)
      .optional(),
  );
const TRUE = new Set(['có', 'co', 'x', 'true', '1', 'yes', 'y']);
const FALSE = new Set(['không', 'khong', 'false', '0', 'no', 'n']);
const cellBool = z.preprocess(
  (v) => {
    const s = str(v as Cell)?.toLowerCase();
    if (s === undefined) return undefined;
    return TRUE.has(s) ? true : FALSE.has(s) ? false : 'sai';
  },
  z.boolean({ error: 'chỉ ghi có hoặc không' }).optional(),
);
/** tiền: số nguyên đồng (ô số nguyên, hoặc chữ "45.000" / "45,000" / "45.000 đ") ⇒ bigint; 45000.5 ⇒ lỗi (C2) */
const cellVnd = z.preprocess(
  (v) => {
    if (typeof v === 'string') v = v.replace(/\s*(đ|₫|vnd)$/i, '');
    const n = toInt(v);
    if (n === undefined) return undefined;
    return Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) < 1e13 ? String(n) : 'sai';
  },
  z
    .string()
    .regex(/^\d+$/, 'giá: số nguyên đồng')
    .transform((d) => BigInt(d))
    .optional(),
);

export const CatalogRow = z.object({
  category: z.preprocess(
    (v) => str(v as Cell),
    z
      .string()
      .max(500)
      .transform((s) =>
        s
          .split('>')
          .map((p) => p.trim())
          .filter(Boolean),
      )
      .pipe(z.array(text(100)).min(1, 'danh mục trống').max(5, 'tối đa 5 cấp')),
  ),
  product: cellText,
  sku_code: cellCode(/^[A-Z0-9][A-Z0-9_.-]{0,31}$/, 'mã mặt hàng: chữ HOA/số/_.- (tối đa 32)'),
  name: cellText,
  sale_unit_type: cellChoice(SALE_TYPE_VI, 'kiểu bán'),
  retail_price: cellVnd,
  std_weight_g: cellInt(1, 100_000),
  weight_min_g: cellInt(1, 100_000),
  weight_max_g: cellInt(1, 100_000),
  tare_g: cellInt(0, 20_000),
  scale_plu: z.preprocess(
    (v) => {
      const s = str(v as Cell);
      return s === undefined ? undefined : /^\d{1,5}$/.test(s) ? s.padStart(5, '0') : s;
    },
    z
      .string()
      .regex(/^[0-9]{5}$/, 'Mã cân 5 chữ số')
      .refine((x) => x !== '00000', 'Mã cân khác 00000')
      .optional(),
  ),
  sold_by_scale: cellBool,
  // ô số: chỉ nhận số nguyên an toàn dài 8 / 13 / 14 (EAN-8 / EAN-13 / GTIN-14 không mất số 0 đầu); khác ⇒ lỗi (C2)
  barcode: z.preprocess(
    (v) =>
      typeof v === 'number'
        ? Number.isSafeInteger(v) && [8, 13, 14].includes(String(v).length)
          ? String(v)
          : NUMERIC_MARK
        : str(v as Cell)?.toUpperCase(),
    z
      .string()
      .refine((x) => x !== NUMERIC_MARK, NUMERIC)
      .pipe(z.string().regex(/^[0-9A-Z-]{4,32}$/, 'mã vạch: 4–32 ký tự số/chữ HOA/-'))
      .refine((x) => !/^2[0-9]{12}$/.test(x), 'mã 13 số bắt đầu bằng 2 dành cho tem cân')
      .optional(),
  ),
  shelf_life_days: cellInt(1, 3650),
  has_ripeness: cellBool,
  is_high_value: cellBool,
  cold_required: cellBool,
});
export type CatalogRowT = z.infer<typeof CatalogRow>;

export const SupplierRow = z
  .object({
    code: cellCode(/^[A-Z0-9][A-Z0-9_-]{0,31}$/, 'mã nhà cung cấp: chữ HOA/số/_- (tối đa 32)'),
    name: cellText,
    type: cellChoice(SUPPLIER_TYPE_VI, 'loại nhà cung cấp'),
    contact_name: cellOptText(100),
    phone: z.preprocess(
      codeText,
      z
        .string()
        .refine((x) => x !== NUMERIC_MARK, NUMERIC)
        .pipe(z.string().max(20))
        .optional(),
    ),
    bank_name: cellOptText(100),
    account_number: z.preprocess(
      (v) => {
        const s = codeText(v);
        return s === NUMERIC_MARK ? s : s?.replace(/[\s.-]/g, '');
      },
      z
        .string()
        .refine((x) => x !== NUMERIC_MARK, NUMERIC)
        .pipe(z.string().regex(/^[0-9]{6,20}$/, 'số tài khoản: 6–20 chữ số'))
        .optional(),
    ),
    account_holder: z.preprocess((v) => str(v as Cell)?.toUpperCase(), text(100).optional()),
    payment_terms_days: cellInt(0, 365),
    note: cellOptText(2000),
  })
  .refine((r) => (r.account_number === undefined) === (r.account_holder === undefined), {
    message: 'số tài khoản và chủ tài khoản đi cùng nhau',
    path: ['account_number'],
  });
export type SupplierRowT = z.infer<typeof SupplierRow>;

/** Lỗi zod của một dòng ⇒ thông điệp ngắn KHÔNG chứa giá trị ô (cột SĐT / số tài khoản không được lặp lại trong báo cáo). */
const VI_CHARS = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

/**
 * Câu báo lỗi tiếng Việt cho một ô: giữ câu riêng của dự án (đã tiếng Việt); câu mặc định tiếng Anh của zod (để trống,
 * quá dài, ngoài khoảng, sai kiểu) ⇒ dịch kèm giới hạn cụ thể (Tiến 2026-11-30: không chữ tiếng Anh / khóa code).
 */
// LƯU Ý: câu riêng của dự án PHẢI có chữ tiếng Việt có dấu — câu không dấu bị coi là câu mặc định của zod và bị thay.
function issueVi(i: z.core.$ZodIssue): string {
  if (VI_CHARS.test(i.message)) return i.message;
  const x = i as unknown as { code: string; input?: unknown; minimum?: unknown; maximum?: unknown; origin?: string };
  const text = x.origin === 'string';
  if (x.code === 'invalid_type')
    return x.input === undefined || x.input === null ? 'bắt buộc, không để trống' : 'sai kiểu dữ liệu';
  if (x.code === 'too_small')
    return text
      ? Number(x.minimum) <= 1
        ? 'bắt buộc, không để trống'
        : `tối thiểu ${vnNum(x.minimum)} ký tự`
      : `nhỏ nhất là ${vnNum(x.minimum)}`;
  if (x.code === 'too_big') return text ? `tối đa ${vnNum(x.maximum)} ký tự` : `lớn nhất là ${vnNum(x.maximum)}`;
  return 'giá trị không hợp lệ';
}

/** lỗi từng ô của một dòng: khóa (để web định vị), tên cột tiếng Việt, câu báo tiếng Việt */
export function rowIssues(
  e: z.ZodError,
  labels: Readonly<Record<string, string>> = {},
): { field: string; label: string; message: string }[] {
  return e.issues.map((i) => {
    const field = String(i.path[0] ?? '');
    const label = labels[field] ?? 'Ô';
    let message = dropLabel(issueVi(i), label);
    // đường dẫn danh mục: lỗi nằm ở một cấp (path [category, chỉ số]) ⇒ nói rõ là từng cấp
    if (field === 'category' && i.path.length > 1 && i.code === 'too_big') message = `mỗi cấp ${message}`;
    return { field, label, message: message.slice(0, 200) };
  });
}

const fold = (s: string) =>
  s
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s*\(.*?\)\s*/g, ' ')
    .trim();

/**
 * Báo cáo ghép "<tên cột>: <câu>" ⇒ bỏ phần tên trường ĐÃ có sẵn ở đầu câu riêng của dự án (review vòng 3: "Mã mặt hàng:
 * mã mặt hàng: …", "Mã cân: Mã cân 5 chữ số"). Câu gốc vẫn dùng nguyên ở chỗ khác (validation API).
 */
function dropLabel(message: string, label: string): string {
  const l = fold(label);
  const m = /^([^:]{1,40}):\s*(.+)$/s.exec(message);
  if (m?.[1] && m[2]) {
    const p = fold(m[1]);
    if (p && (l.includes(p) || p.includes(l))) return m[2];
  }
  // "Mã cân 5 chữ số" / "Mã cân khác 00000" — câu bắt đầu đúng bằng tên cột
  // Cắt theo đúng tiền tố đã khớp trên câu NFC (không theo độ dài tên đã chuẩn hóa). Không cắt khi phần còn lại bắt đầu
  // bằng liên từ — "số tài khoản và chủ tài khoản đi cùng nhau" phải giữ nguyên (review vòng 4).
  const nfc = message.normalize('NFC');
  const base = label
    .normalize('NFC')
    .replace(/\s*\(.*?\)\s*$/, '')
    .trim();
  if (base && nfc.toLowerCase().startsWith(`${base.toLowerCase()} `)) {
    const rest = nfc.slice(base.length).trim();
    // `\b` của JS không coi chữ có dấu ("à") là chữ ⇒ dùng (?=\s|$) (review vòng 5)
    if (rest && !/^(và|hoặc|hay|với|cùng)(?=\s|$)/i.test(rest)) return rest;
  }
  return message;
}

// ───────── file mẫu ─────────

const SAMPLE: Record<ImportType, Record<string, string | number>[]> = {
  CATALOG: [
    {
      category: 'Trái cây > Cam',
      product: 'Cam sành',
      sku_code: 'CAM-SANH-KG',
      name: 'Cam sành (kg)',
      sale_unit_type: SALE_TYPE_VI.WEIGHT,
      retail_price: 45000,
      scale_plu: '00101',
      sold_by_scale: 'có',
    },
    {
      category: 'Trái cây > Táo',
      product: 'Táo Envy',
      sku_code: 'TAO-ENVY-QUA',
      name: 'Táo Envy (quả)',
      sale_unit_type: SALE_TYPE_VI.PIECE_FIXED,
      retail_price: 35000,
      barcode: '8938505970011',
    },
  ],
  SUPPLIER: [{ code: 'VUON-MAU', name: 'Vườn mẫu (DEV)', type: SUPPLIER_TYPE_VI.FARM, payment_terms_days: 7 }],
};

/** File mẫu .xlsx: sheet dữ liệu (tiêu đề "Tên (khoa)", 1–2 dòng mẫu) + sheet hướng dẫn. */
export async function templateXlsx(t: ImportType): Promise<Buffer> {
  const cols = columnsOf(t);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'fruit-retail';
  const ws = wb.addWorksheet(t === 'CATALOG' ? 'Mặt hàng' : 'Nhà cung cấp');
  ws.columns = cols.map((c) => ({ header: `${c.label}${c.required ? ' *' : ''}`, key: c.key, width: 22 }));
  ws.getRow(1).font = { bold: true };
  for (const r of SAMPLE[t]) ws.addRow(r);
  // mã vạch / PLU / SĐT / số TK là CHUỖI (Excel tự bỏ số 0 đầu nếu để kiểu số)
  for (const k of ['scale_plu', 'barcode', 'phone', 'account_number', 'sku_code', 'code'])
    if (cols.some((c) => c.key === k)) ws.getColumn(k).numFmt = '@';
  const help = wb.addWorksheet('Hướng dẫn');
  help.columns = [
    { header: 'Cột', key: 'col', width: 32 },
    { header: 'Bắt buộc', key: 'req', width: 10 },
    { header: 'Ghi chú', key: 'hint', width: 80 },
  ];
  help.getRow(1).font = { bold: true };
  for (const c of cols) help.addRow({ col: c.label, req: c.required ? 'có' : '', hint: c.hint });
  help.addRow({});
  help.addRow({
    col: 'Lưu ý',
    hint: 'Không dùng công thức (file có công thức bị từ chối). Tối đa 5.000 dòng, dung lượng tối đa 5 megabyte.',
  });
  help.addRow({
    col: 'Số',
    hint: 'Ô số phải là số nguyên (không thập phân). Chữ "1.000" / "1,000" hiểu là một nghìn. Mã vạch, số tài khoản, số điện thoại: định dạng cột là Chữ (Text).',
  });
  help.addRow({
    col: 'Không nhận',
    hint: 'Macro, form control (checkbox), đối tượng nhúng, liên kết ngoài, sheet dữ liệu bị ẩn.',
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}
