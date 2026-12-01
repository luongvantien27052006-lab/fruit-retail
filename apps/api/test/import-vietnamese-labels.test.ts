import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { SALE_TYPE_VI } from '../src/catalog/catalog-rules';
import {
  CATALOG_COLUMNS,
  CatalogRow,
  rowIssues,
  SUPPLIER_COLUMNS,
  SupplierRow,
  templateXlsx,
} from '../src/imports/import-columns';
import { readSheet } from '../src/imports/xlsx-safe';
import { SUPPLIER_TYPE_VI } from '../src/org/suppliers.service';

describe('file Excel: tiêu đề cột chỉ là tên tiếng Việt (file mẫu mới) hoặc kèm khóa (file cũ)', () => {
  const keys = CATALOG_COLUMNS.map((c) => c.key);
  const labels = Object.fromEntries(CATALOG_COLUMNS.map((c) => [c.key, c.label]));
  async function file(headers: string[]) {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Mặt hàng');
    ws.addRow(headers);
    ws.addRow(['Trái cây', 'Cam', 'CAM-1', 'Cam sành', 'Bán cân']);
    return Buffer.from(await wb.xlsx.writeBuffer());
  }
  it('khớp theo tên (bỏ dấu *, khác hoa thường / khoảng trắng) và theo khóa trong ngoặc', async () => {
    const byName = await readSheet(
      await file(['Danh mục *', 'sản phẩm', '  Mã mặt hàng  *', 'Tên mặt hàng', 'KIỂU BÁN']),
      keys,
      labels,
    );
    expect(byName.rows[0]?.values).toMatchObject({
      category: 'Trái cây',
      product: 'Cam',
      sku_code: 'CAM-1',
      name: 'Cam sành',
      sale_unit_type: 'Bán cân',
    });
    expect(byName.missing).not.toContain('sku_code');
    const old = await readSheet(
      await file([
        'Danh mục (category)',
        'Sản phẩm (product)',
        'Mã SKU (sku_code)',
        'Tên SKU (name)',
        'x (sale_unit_type)',
      ]),
      keys,
      labels,
    );
    expect(old.rows[0]?.values['sku_code']).toBe('CAM-1');
  });

  it('chữ có dấu dạng tổ hợp (NFD) vẫn khớp tên cột và kiểu bán; trùng cột (tên mới + khóa cũ) ⇒ báo bằng tên tiếng Việt', async () => {
    const nfd = (s: string) => s.normalize('NFD');
    const s = await readSheet(
      await file([nfd('Danh mục'), nfd('Sản phẩm'), nfd('Mã mặt hàng'), nfd('Tên mặt hàng'), nfd('Kiểu bán')]),
      keys,
      labels,
    );
    expect(s.missing.filter((k) => ['category', 'product', 'sku_code', 'name', 'sale_unit_type'].includes(k))).toEqual(
      [],
    );
    const r = CatalogRow.safeParse({ ...base, sale_unit_type: nfd('Bán cân') });
    expect(r.success && r.data.sale_unit_type).toBe('WEIGHT');
    await expect(readSheet(await file(['Mã mặt hàng', 'Mã SKU (sku_code)']), keys, labels)).rejects.toThrow(
      'Cột "Mã mặt hàng" xuất hiện hai lần',
    );
    // tên cũ "(g)" của file mẫu bản trước vẫn khớp
    const g = await readSheet(await file(['Khối lượng chuẩn (g)']), keys, labels);
    expect(g.missing).not.toContain('std_weight_g');
  });

  it('file dựng từ file mẫu MỚI: đọc đủ mọi cột (tên kết thúc "(gam)" không bị hiểu là khóa "gam")', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await templateXlsx('CATALOG')) as unknown as ArrayBuffer);
    const s = await readSheet(Buffer.from(await wb.xlsx.writeBuffer()), keys, labels);
    expect(s.missing).toEqual([]);
    const sample = s.rows[0]?.values ?? {};
    expect(Object.keys(sample).sort()).toEqual([...keys].sort());
    for (const c of CATALOG_COLUMNS) expect(c.label, c.key).not.toMatch(/\(g\)/);
  });
});

// Tiến 2026-11-30: không viết tắt / không bắt gõ mã tiếng Anh trên file Excel người dùng điền.
const base = { category: 'Trái cây', product: 'Cam', sku_code: 'CAM-1', name: 'Cam' };

describe('file Excel: kiểu bán / loại nhà cung cấp nhận tên tiếng Việt', () => {
  it('tên đầy đủ, phần trước ngoặc, khác hoa thường / khoảng trắng, và mã cũ đều nhận', () => {
    const cases: [string, string][] = [
      ['Bán cân (giá/kg)', 'WEIGHT'],
      ['bán cân', 'WEIGHT'],
      ['  BÁN   CÂN ', 'WEIGHT'],
      ['Theo cái/quả, giá cố định', 'PIECE_FIXED'],
      ['Hộp/gói định lượng', 'PACK_FIXED'],
      ['Combo', 'BUNDLE'],
      ['WEIGHT', 'WEIGHT'],
      ['piece_fixed', 'PIECE_FIXED'],
    ];
    for (const [cell, code] of cases) {
      const r = CatalogRow.safeParse({ ...base, sale_unit_type: cell });
      expect(r.success, cell).toBe(true);
      if (r.success) expect(r.data.sale_unit_type).toBe(code);
    }
    const s = SupplierRow.safeParse({ code: 'VUON-1', name: 'Vườn', type: 'nhà vườn' });
    expect(s.success && s.data.type).toBe('FARM');
    expect(SupplierRow.safeParse({ code: 'DM-1', name: 'Đầu mối', type: 'Đầu mối / bán buôn' }).success).toBe(true);
  });

  it('tên sai ⇒ lỗi liệt kê các tên tiếng Việt hợp lệ (không mã tiếng Anh)', () => {
    const r = CatalogRow.safeParse({ ...base, sale_unit_type: 'bán ký' });
    expect(r.success).toBe(false);
    const msg = r.success ? '' : (r.error.issues[0]?.message ?? '');
    expect(msg).toContain('Bán cân (giá/kg)');
    expect(msg).not.toContain('WEIGHT');
  });

  it('file mẫu: gợi ý cột và dòng ví dụ dùng tên tiếng Việt; tên cột không viết tắt', async () => {
    const hint = CATALOG_COLUMNS.find((c) => c.key === 'sale_unit_type')?.hint ?? '';
    for (const vi of Object.values(SALE_TYPE_VI)) expect(hint).toContain(vi);
    expect(hint).not.toContain('WEIGHT');
    expect(Object.values(SUPPLIER_TYPE_VI)).toContain('Nhà vườn');
    for (const c of CATALOG_COLUMNS) expect(c.label, c.key).not.toMatch(/\b(SKU|PLU|NCC)\b/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await templateXlsx('CATALOG')) as unknown as ArrayBuffer);
    const cells: string[] = [];
    wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((c) => cells.push(String(c.value ?? '')))));
    expect(cells.join('\n')).not.toMatch(/\b(WEIGHT|PIECE_FIXED|SKU|PLU|NCC)\b/);
    expect(cells).toContain(SALE_TYPE_VI.WEIGHT);
    expect(wb.worksheets[0]?.name).toBe('Mặt hàng');
  });
});

describe('báo lỗi từng dòng: tên cột + câu tiếng Việt (không khóa code, không chữ tiếng Anh của thư viện)', () => {
  const labels = Object.fromEntries(CATALOG_COLUMNS.map((c) => [c.key, c.label]));
  const issues = (v: Record<string, unknown>) => {
    const r = CatalogRow.safeParse(v);
    if (r.success) throw new Error('phải lỗi');
    return rowIssues(r.error, labels);
  };
  it('ô bắt buộc trống, chữ quá dài, số ngoài khoảng', () => {
    const empty = issues({ product: 'Cam', sku_code: 'CAM-1', name: 'Cam', sale_unit_type: 'Bán cân' });
    expect(empty[0]).toMatchObject({ field: 'category', label: 'Danh mục', message: 'bắt buộc, không để trống' });
    const long = issues({ ...base, product: 'x'.repeat(201), sale_unit_type: 'Bán cân' });
    expect(long[0]?.message).toBe('tối đa 200 ký tự');
    const neg = issues({ ...base, sale_unit_type: 'Bán cân', tare_g: -1 });
    expect(neg[0]).toMatchObject({ label: 'Bì (gam)', message: 'phải từ 0 đến 20.000' });
    for (const i of [...empty, ...long, ...neg]) {
      expect(i.message).not.toMatch(/[A-Za-z]{4,}/);
      expect(i.label).not.toMatch(/_/);
    }
  });
});

describe('báo lỗi từng dòng: không lặp tên cột ("Mã mặt hàng: mã mặt hàng: …")', () => {
  const cat = Object.fromEntries(CATALOG_COLUMNS.map((c) => [c.key, c.label]));
  const sup = Object.fromEntries(SUPPLIER_COLUMNS.map((c) => [c.key, c.label]));
  const msgs = (
    schema: typeof CatalogRow | typeof SupplierRow,
    v: Record<string, unknown>,
    labels: Record<string, string>,
  ) => {
    const r = schema.safeParse(v);
    if (r.success) throw new Error('phải lỗi');
    return rowIssues(r.error, labels).map((i) => `${i.label}: ${i.message}`);
  };
  it('mã, kiểu bán, mã vạch, mã cân, giá, loại / số tài khoản nhà cung cấp, đường dẫn danh mục, ô có / không', () => {
    const lines = [
      ...msgs(CatalogRow, { ...base, sku_code: 'mã sai!', sale_unit_type: 'bán ký' }, cat),
      ...msgs(CatalogRow, { ...base, sale_unit_type: 'Bán cân', barcode: '1', scale_plu: '00000' }, cat),
      ...msgs(
        CatalogRow,
        { ...base, sale_unit_type: 'Bán cân', scale_plu: '12', retail_price: 'abc', sold_by_scale: 'hm' },
        cat,
      ),
      ...msgs(CatalogRow, { ...base, category: `Trái cây > ${'x'.repeat(101)}`, sale_unit_type: 'Bán cân' }, cat),
      ...msgs(
        SupplierRow,
        { code: 'sai!', name: 'Vườn', type: 'gì đó', account_number: '12', account_holder: 'A' },
        sup,
      ),
    ];
    expect(lines.length).toBeGreaterThanOrEqual(10);
    for (const l of lines) {
      const [label, ...rest] = l.split(': ');
      const body = rest.join(': ').toLowerCase();
      expect(body.startsWith((label ?? '').toLowerCase().replace(/\s*\(.*\)$/, '')), l).toBe(false);
    }
    expect(lines).toContain('Mã cân: khác 00000');
    expect(lines.some((l) => l === 'Danh mục: mỗi cấp tối đa 100 ký tự')).toBe(true);
    expect(lines.some((l) => l.includes('chỉ ghi có hoặc không'))).toBe(true);
  });

  it('câu "đi cùng nhau" giữ nguyên (không cắt thành "và chủ tài khoản…")', () => {
    const r = SupplierRow.safeParse({ code: 'VUON-1', name: 'Vườn', type: 'Nhà vườn', account_number: '1234567' });
    if (r.success) throw new Error('phải lỗi');
    const lines = rowIssues(r.error, Object.fromEntries(SUPPLIER_COLUMNS.map((c) => [c.key, c.label]))).map(
      (i) => `${i.label}: ${i.message}`,
    );
    for (const l of lines) expect(l, l).not.toMatch(/: (và|hoặc|hay|với|cùng)(?=\s|$)/);
    expect(lines).toContain('Số tài khoản: số tài khoản và chủ tài khoản đi cùng nhau');
  });
});
