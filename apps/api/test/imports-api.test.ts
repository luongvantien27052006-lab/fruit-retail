import { createHash } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CATALOG_COLUMNS, SUPPLIER_COLUMNS } from '../src/imports/import-columns';
import { ImportProcessor } from '../src/imports/import-processor';
import { inspectXlsx, XlsxRejected } from '../src/imports/xlsx-safe';
import { ConsumerRunner } from '../src/infra/outbox/consumer-runner';
import { EVENT_CONSUMERS, type EventConsumer } from '../src/infra/outbox/events';
import { PrismaService } from '../src/infra/prisma.service';
import { WorkerModule } from '../src/worker.module';
import { schemaErrors } from './helpers/contract';
import { type AdminEnv, type Client, startAdminEnv } from './helpers/admin-env';
import { buildZip, CONTENT_TYPES_XLSX } from './helpers/zip';

// CP04 lát 5 — nhập / xuất Excel (PostgreSQL + Redis + S3 thật). Cổng T40: 200 SKU, 3 trùng mã vạch, bỏ qua ⇒ 197 nhập +
// báo 3; file độc (công thức, zip bomb, macro) bị từ chối; dry-run không ghi gì.

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
type Row = Record<string, string | number | { formula: string } | null>;

async function xlsx(cols: readonly { key: string; label: string }[], rows: Row[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Dữ liệu');
  ws.columns = cols.map((c) => ({ header: `${c.label} (${c.key})`, key: c.key }));
  for (const r of rows) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('Nhập / xuất Excel (CP04 lát 5)', () => {
  let e: AdminEnv;
  let su: Client;
  const err = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];

  beforeAll(async () => {
    e = await startAdminEnv({ s3: true });
    su = await e.masterStepUp();
  }, 240_000);
  afterAll(async () => {
    await e?.close();
  });

  async function upload(buf: Buffer): Promise<string> {
    // trần presign 20 file / giờ / người (CP03) — test tải nhiều file ⇒ (owner) lùi mốc tạo các file cũ
    await e.db.q(`UPDATE core.files SET created_at = created_at - interval '2 days' WHERE created_by = $1`, [
      e.masterId,
    ]);
    const p = await e.master.post('/files/presign', {
      kind: 'IMPORT_XLSX',
      mime: XLSX,
      bytes: buf.length,
      sha256: createHash('sha256').update(buf).digest('hex'),
      capture_source: 'GALLERY',
    });
    expect(p.status).toBe(200);
    const put = await fetch(p.body.upload_url as string, {
      method: 'PUT',
      headers: { 'Content-Type': XLSX },
      body: new Uint8Array(buf),
    });
    expect(put.ok).toBe(true);
    const c = await e.master.post(`/files/${p.body.id as string}/complete`, {});
    expect(c.status).toBe(200);
    return p.body.id as string;
  }
  /** tạo lượt + chạy processor như worker; trả lượt sau khi chạy */
  async function runImport(buf: Buffer, body: { type?: string; mode: string; dry_run: boolean }) {
    const file_id = await upload(buf);
    const c = await su.post('/admin/imports', {
      type: body.type ?? 'CATALOG',
      file_id,
      mode_on_duplicate: body.mode,
      dry_run: body.dry_run,
    });
    expect(c.status).toBe(201);
    expect(schemaErrors('ImportJob', c.body)).toEqual([]);
    expect(c.body.status).toBe('PENDING');
    await e.app.get(ImportProcessor).run(c.body.id as string);
    const g = await e.master.get(`/admin/imports/${c.body.id as string}`);
    expect(g.status).toBe(200);
    expect(schemaErrors('ImportJob', g.body)).toEqual([]);
    return g.body as {
      id: string;
      status: string;
      error: string | null;
      total_rows: number;
      ok_rows: number;
      skipped_rows: number;
      error_rows: number;
      report: {
        created: number;
        skipped: number;
        updated: number;
        errors: number;
        reason?: string;
        rows: { row: number; status: string; key?: string; field?: string; message?: string }[];
      };
    };
  }
  const ean = (n: number) => {
    const body = `893${String(n).padStart(9, '0')}`;
    const s = [...body].reduce((a, d, i) => a + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
    return `${body}${(10 - (s % 10)) % 10}`;
  };
  const countSkus = async (prefix: string) =>
    (await e.db.q(`SELECT count(*)::int AS n FROM core.skus WHERE sku_code LIKE $1`, [`${prefix}%`]))[0]?.n as number;

  it('T40: 200 SKU, 3 trùng mã vạch, chế độ bỏ qua ⇒ dry-run không ghi, chạy thật 197 nhập + báo 3', async () => {
    const tag = `T40${e.hex(2)}`;
    // một SKU có sẵn giữ mã vạch ean(9001) ⇒ dòng 50 trùng bản ghi đã có
    const cat = await e.master.post('/admin/categories', { name: `Có sẵn ${tag}` });
    const prod = await e.master.post('/admin/products', { category_id: cat.body.id as string, name: 'SP có sẵn' });
    const pre = await e.master.post('/admin/skus', {
      product_id: prod.body.id as string,
      sku_code: `PRE-${tag}`,
      name: 'Có sẵn',
      sale_unit_type: 'PIECE_FIXED',
      barcode: ean(9001),
    });
    expect(pre.status).toBe(201);
    const rows: Row[] = Array.from({ length: 200 }, (_, i) => ({
      category: `Trái cây ${tag} > ${i % 2 ? 'Cam' : 'Táo'}`,
      product: `SP ${i % 10}`,
      sku_code: `${tag}-${String(i + 1).padStart(3, '0')}`,
      name: `Hàng ${i + 1}`,
      sale_unit_type: i % 2 ? 'WEIGHT' : 'PIECE_FIXED',
      retail_price: 10000 + i,
      barcode: ean(i + 1),
    }));
    // 3 trùng: dòng 50 (Excel 51) trùng SKU có sẵn; dòng 120, 180 trùng dòng 10, 20 trong file
    (rows[49] as Row).barcode = ean(9001);
    (rows[119] as Row).barcode = ean(10);
    (rows[179] as Row).barcode = ean(20);
    const buf = await xlsx(CATALOG_COLUMNS, rows);

    const dry = await runImport(buf, { mode: 'SKIP', dry_run: true });
    expect(dry.status).toBe('COMPLETED');
    expect(dry.report).toMatchObject({ created: 197, skipped: 3, errors: 0 });
    expect(await countSkus(`${tag}-`)).toBe(0);

    const job = await runImport(buf, { mode: 'SKIP', dry_run: false });
    expect(job).toMatchObject({ status: 'COMPLETED', total_rows: 200, ok_rows: 197, skipped_rows: 3, error_rows: 0 });
    const skipped = job.report.rows.filter((r) => r.status === 'SKIPPED');
    expect(skipped.map((r) => [r.row, r.field])).toEqual([
      [51, 'barcode'],
      [121, 'barcode'],
      [181, 'barcode'],
    ]);
    expect(await countSkus(`${tag}-`)).toBe(197);
    // giá lẻ có lịch sử (lý do nêu lượt nhập), người đổi = Master tạo lượt
    const [s] = await e.db.q(
      `SELECT s.retail_price_per_kg::text AS kg, l.reason, l.changed_by::text AS by FROM core.skus s
       JOIN core.price_change_logs l ON l.sku_id = s.id WHERE s.sku_code = $1`,
      [`${tag}-002`],
    );
    expect(s).toMatchObject({ kg: '10001', by: e.masterId });
    expect(s?.reason).toContain(job.id);
    // audit từng SKU + tổng kết, người thực hiện = Master
    const [au] = await e.db.q(
      `SELECT count(*)::int AS n FROM audit.logs WHERE action = 'sku.create' AND actor_id = $1 AND request_id = $2`,
      [e.masterId, job.id],
    );
    expect(au?.n).toBe(197);
    const [done] = await e.db.q(`SELECT after FROM audit.logs WHERE action = 'import.complete' AND resource_id = $1`, [
      job.id,
    ]);
    expect(done?.after).toMatchObject({ okRows: 197, skippedRows: 3 });
    // chạy lại cùng lượt (giao sự kiện lần 2) ⇒ không làm gì
    await e.app.get(ImportProcessor).run(job.id);
    expect(await countSkus(`${tag}-`)).toBe(197);
  }, 180_000);

  it('chế độ STOP: gặp trùng ⇒ dừng, không nhập dòng nào; UPDATE: sửa SKU trùng mã, trùng mã vạch SKU khác ⇒ lỗi dòng', async () => {
    const tag = `UP${e.hex(2)}`;
    const base = (i: number): Row => ({
      category: `DM ${tag}`,
      product: 'SP',
      sku_code: `${tag}-${i}`,
      name: `Tên ${i}`,
      sale_unit_type: 'WEIGHT',
      retail_price: 20000,
      barcode: ean(5000 + i),
    });
    const first = await runImport(await xlsx(CATALOG_COLUMNS, [base(1), base(2)]), { mode: 'SKIP', dry_run: false });
    expect(first.ok_rows).toBe(2);

    const stop = await runImport(await xlsx(CATALOG_COLUMNS, [base(3), base(1)]), { mode: 'STOP', dry_run: false });
    expect(stop.status).toBe('FAILED');
    expect(stop.error).toMatch(/dòng 3/);
    expect(await countSkus(`${tag}-3`)).toBe(0);

    const upd = await runImport(
      await xlsx(CATALOG_COLUMNS, [
        { ...base(1), name: 'Tên mới', retail_price: 25000 },
        { ...base(2), barcode: ean(5001) }, // mã vạch của SKU 1 ⇒ không cập nhật được
        base(4),
      ]),
      { mode: 'UPDATE', dry_run: false },
    );
    expect(upd).toMatchObject({ status: 'COMPLETED', ok_rows: 2, error_rows: 1 });
    expect(upd.report.rows.map((r) => r.status)).toEqual(['UPDATED', 'ERROR', 'CREATED']);
    const [s1] = await e.db.q(`SELECT name, retail_price_per_kg::text AS kg FROM core.skus WHERE sku_code = $1`, [
      `${tag}-1`,
    ]);
    expect(s1).toEqual({ name: 'Tên mới', kg: '25000' });
  }, 120_000);

  it('lỗi từng dòng: thiếu / sai dữ liệu ⇒ báo dòng + cột, dòng khác vẫn nhập; thiếu cột bắt buộc ⇒ FAILED', async () => {
    const tag = `ER${e.hex(2)}`;
    const job = await runImport(
      await xlsx(CATALOG_COLUMNS, [
        { category: `DM ${tag}`, product: 'SP', sku_code: `${tag}-1`, name: 'Đúng', sale_unit_type: 'WEIGHT' },
        { category: `DM ${tag}`, product: 'SP', sku_code: `${tag}-2`, name: 'Sai kiểu', sale_unit_type: 'KHONG_CO' },
        {
          category: `DM ${tag}`,
          product: 'SP',
          sku_code: `${tag}-3`,
          name: 'Giá âm',
          sale_unit_type: 'WEIGHT',
          retail_price: -5,
        },
        // hộp cố định thiếu định lượng ⇒ service từ chối (quy tắc kiểu bán)
        { category: `DM ${tag}`, product: 'SP', sku_code: `${tag}-4`, name: 'Thiếu g', sale_unit_type: 'PACK_FIXED' },
        {
          category: `DM ${tag}`,
          product: 'SP',
          sku_code: `${tag}-5`,
          name: 'Mã vạch sai',
          sale_unit_type: 'PIECE_FIXED',
          barcode: '8938505970012',
        },
      ]),
      { mode: 'SKIP', dry_run: false },
    );
    expect(job.report.rows.map((r) => [r.row, r.status, r.field ?? null])).toEqual([
      [2, 'CREATED', null],
      [3, 'ERROR', 'sale_unit_type'],
      [4, 'ERROR', 'retail_price'],
      [5, 'ERROR', 'std_weight_g'],
      [6, 'ERROR', 'barcode'],
    ]);
    expect(job).toMatchObject({ status: 'COMPLETED', ok_rows: 1, error_rows: 4 });
    expect(await countSkus(`${tag}-`)).toBe(1);

    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('x').addRow(['Mã SKU (sku_code)', 'Tên SKU (name)']);
    const miss = await runImport(Buffer.from(await wb.xlsx.writeBuffer()), { mode: 'SKIP', dry_run: false });
    expect(miss.status).toBe('FAILED');
    expect(miss.error).toMatch(/Thiếu cột bắt buộc/);
  }, 120_000);

  it('file độc bị từ chối: công thức, zip bomb, macro, không phải xlsx — không ghi gì', async () => {
    const tag = `BAD${e.hex(2)}`;
    const formula = await xlsx(CATALOG_COLUMNS, [
      {
        category: `DM ${tag}`,
        product: 'SP',
        sku_code: `${tag}-1`,
        name: { formula: 'HYPERLINK("http://x","bấm")' },
        sale_unit_type: 'WEIGHT',
      },
    ]);
    const f1 = await runImport(formula, { mode: 'SKIP', dry_run: false });
    expect(f1.status).toBe('FAILED');
    expect(f1.report.reason).toBe('FORMULA');

    const bomb = buildZip([
      { name: '[Content_Types].xml', data: CONTENT_TYPES_XLSX },
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.alloc(40 * 1024 * 1024, 0x41) },
    ]);
    expect(bomb.length).toBeLessThan(5 * 1024 * 1024);
    const f2 = await runImport(bomb, { mode: 'SKIP', dry_run: false });
    expect([f2.status, f2.report.reason]).toEqual(['FAILED', 'ZIP_BOMB']);

    const macro = buildZip([
      { name: '[Content_Types].xml', data: CONTENT_TYPES_XLSX },
      { name: 'xl/vbaProject.bin', data: Buffer.from('macro') },
    ]);
    const f3 = await runImport(macro, { mode: 'SKIP', dry_run: false });
    expect([f3.status, f3.report.reason]).toEqual(['FAILED', 'ACTIVE_CONTENT']);

    const notXlsx = buildZip([{ name: 'a.txt', data: Buffer.from('xin chào') }]);
    const f4 = await runImport(notXlsx, { mode: 'SKIP', dry_run: false });
    expect([f4.status, f4.report.reason]).toEqual(['FAILED', 'NOT_XLSX']);
    expect(await countSkus(`${tag}-`)).toBe(0);
  }, 120_000);

  it('nhập NCC: SĐT / tài khoản mã hóa; báo cáo + audit không chứa SĐT / số tài khoản', async () => {
    const tag = `NC${e.hex(2)}`;
    const job = await runImport(
      await xlsx(SUPPLIER_COLUMNS, [
        {
          code: `${tag}-1`,
          name: 'Vườn A',
          type: 'FARM',
          phone: '0912 777 888',
          bank_name: 'ACB',
          account_number: '123456789012',
          account_holder: 'tran van a',
        },
        { code: `${tag}-2`, name: 'Sai SĐT', type: 'FARM', phone: '0123' },
        { code: `${tag}-3`, name: 'Thiếu chủ TK', type: 'OTHER', account_number: '99998888777' },
      ]),
      { type: 'SUPPLIER', mode: 'SKIP', dry_run: false },
    );
    expect(job).toMatchObject({ status: 'COMPLETED', ok_rows: 1, error_rows: 2 });
    const [s] = await e.db.q(
      `SELECT id::text, phone_enc IS NOT NULL AS p, bank_enc IS NOT NULL AS b FROM core.suppliers WHERE code = $1`,
      [`${tag}-1`],
    );
    expect(s).toMatchObject({ p: true, b: true });
    const leaks = ['912777888', '0912', '123456789012', '99998888777', 'TRAN VAN A', 'tran van a'];
    const report = JSON.stringify(job);
    for (const l of leaks) expect(report).not.toContain(l);
    const logs = JSON.stringify(
      await e.db.q(`SELECT before, after, reason FROM audit.logs WHERE request_id = $1 OR resource_id = $1`, [job.id]),
    );
    for (const l of leaks) expect(logs).not.toContain(l);
  }, 120_000);

  it('quyền: tạo lượt cần Master + step-up; file phải của chính người gọi, đã READY, loại IMPORT_XLSX', async () => {
    const id = await upload(await xlsx(CATALOG_COLUMNS, []));
    const body = { type: 'CATALOG', file_id: id, mode_on_duplicate: 'SKIP', dry_run: true };
    // phiên Master đã step-up ở beforeAll ⇒ cho hết hạn để thử, rồi step-up lại
    await e.db.q(`UPDATE core.sessions SET step_up_until = now() - interval '1 minute' WHERE user_id = $1`, [
      e.masterId,
    ]);
    expect(err(await e.master.post('/admin/imports', body))).toEqual([403, 'STEP_UP_REQUIRED']);
    su = await e.masterStepUp();
    const sm = await e.storeManager();
    expect((await sm.post('/admin/imports', body)).status).toBe(403); // guard kiểm step-up trước quyền (có sẵn CP03)
    expect(err(await sm.get('/admin/imports'))).toEqual([403, 'ACTION_FORBIDDEN']);
    expect(err(await su.post('/admin/imports', { ...body, file_id: e.masterId }))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    expect(err(await su.post('/admin/imports', { ...body, mode_on_duplicate: 'MERGE' }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    // nhân viên không tải được file IMPORT_XLSX
    const p = await sm.post('/files/presign', {
      kind: 'IMPORT_XLSX',
      mime: XLSX,
      bytes: 100,
      sha256: 'a'.repeat(64),
      capture_source: 'GALLERY',
    });
    expect(err(p)).toEqual([403, 'ACTION_FORBIDDEN']);
    const l = await e.master.get('/admin/imports?limit=5');
    expect(l.status).toBe(200);
    expect(schemaErrors('ImportJobList', l.body)).toEqual([]);
  }, 120_000);

  it('file mẫu + xuất danh sách: SKU xuất cùng cột với file nhập; NCC không có SĐT / số tài khoản', async () => {
    const t = await e.master
      .get('/admin/imports/templates/CATALOG')
      .buffer(true)
      .parse((res, cb) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => cb(null, Buffer.concat(parts)));
      });
    expect(t.status).toBe(200);
    expect(t.headers['content-type']).toContain(XLSX);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(t.body as ArrayBuffer);
    expect(wb.worksheets[0]?.getRow(1).getCell(1).value).toBe('Danh mục *');

    const ex = await e.master.post('/admin/catalog-exports', { list: 'skus' });
    expect(ex.status).toBe(201);
    expect(schemaErrors('CatalogExport', ex.body)).toEqual([]);
    const got = await fetch(ex.body.url as string);
    expect(got.ok).toBe(true);
    const wb2 = new ExcelJS.Workbook();
    await wb2.xlsx.load(await got.arrayBuffer());
    const head = (wb2.worksheets[0]?.getRow(1).values as unknown[]).slice(1, CATALOG_COLUMNS.length + 1);
    expect(head).toEqual(CATALOG_COLUMNS.map((c) => c.label));
    // xuất ⇒ nhập lại nguyên file (tiêu đề chỉ tên tiếng Việt, kiểu bán tên tiếng Việt): không dòng nào lỗi
    const back = await runImport(Buffer.from(await wb2.xlsx.writeBuffer()), { mode: 'SKIP', dry_run: true });
    expect(back.status).toBe('COMPLETED');
    expect(back.report.errors).toBe(0);
    expect(back.report.rows.filter((r) => r.status === 'ERROR')).toEqual([]);

    await e.master.post('/admin/suppliers', {
      code: `EXP${e.hex()}`,
      name: 'NCC xuất',
      type: 'FARM',
      phone: '0909 123 456',
      bank_account: { account_number: '5556667778', account_holder: 'A B' },
    });
    const sx = await e.master.post('/admin/catalog-exports', { list: 'suppliers' });
    const raw = Buffer.from(await (await fetch(sx.body.url as string)).arrayBuffer());
    const wb3 = new ExcelJS.Workbook();
    await wb3.xlsx.load(raw as unknown as ArrayBuffer);
    const all = JSON.stringify(wb3.worksheets[0]?.getSheetValues());
    for (const l of ['909123456', '0909', '5556667778']) expect(all).not.toContain(l);
    for (const list of ['categories', 'stores', 'locations'])
      expect((await e.master.post('/admin/catalog-exports', { list })).status).toBe(201);
    const sm = await e.storeManager();
    expect(err(await sm.post('/admin/catalog-exports', { list: 'skus' }))).toEqual([403, 'ACTION_FORBIDDEN']);
    const [a] = await e.db.q(`SELECT after FROM audit.logs WHERE action = 'export.create' AND resource_id = $1`, [
      sx.body.file_id,
    ]);
    expect(a?.after).toMatchObject({ list: 'suppliers' });
  }, 120_000);

  it('review vòng 1: thiếu cột tùy chọn, ô số không đọc sai, bộ nhớ đệm danh mục khi dòng lỗi, cập nhật mã vạch', async () => {
    const tag = `RV${e.hex(2)}`;
    // C1: chỉ cột bắt buộc (cả CATALOG lẫn SUPPLIER)
    const req = CATALOG_COLUMNS.filter((c) => c.required);
    const onlyReq = await runImport(
      await xlsx(req, [
        { category: `DM ${tag}`, product: 'SP', sku_code: `${tag}-R`, name: 'Tối thiểu', sale_unit_type: 'WEIGHT' },
      ]),
      { mode: 'SKIP', dry_run: false },
    );
    expect(onlyReq).toMatchObject({ status: 'COMPLETED', ok_rows: 1 });
    const sup = await runImport(
      await xlsx(
        SUPPLIER_COLUMNS.filter((c) => c.required),
        [{ code: `${tag}-S`, name: 'NCC tối thiểu', type: 'OTHER' }],
      ),
      { type: 'SUPPLIER', mode: 'SKIP', dry_run: false },
    );
    expect(sup).toMatchObject({ status: 'COMPLETED', ok_rows: 1 });

    // C2: ô kiểu SỐ không bị đọc sai; chữ "45.000" là 45.000 đồng
    const nums = await runImport(
      await xlsx(CATALOG_COLUMNS, [
        {
          category: `N ${tag}`,
          product: 'SP',
          sku_code: `${tag}-N1`,
          name: 'a',
          sale_unit_type: 'WEIGHT',
          retail_price: 45000.5,
        },
        {
          category: `N ${tag}`,
          product: 'SP',
          sku_code: `${tag}-N2`,
          name: 'b',
          sale_unit_type: 'PACK_FIXED',
          std_weight_g: 250.5,
        },
        {
          category: `N ${tag}`,
          product: 'SP',
          sku_code: `${tag}-N3`,
          name: 'c',
          sale_unit_type: 'PIECE_FIXED',
          barcode: 12345678905,
        },
        {
          category: `N ${tag}`,
          product: 'SP',
          sku_code: `${tag}-N4`,
          name: 'd',
          sale_unit_type: 'WEIGHT',
          retail_price: '45.000',
        },
      ]),
      { mode: 'SKIP', dry_run: false },
    );
    expect(nums.report.rows.map((r) => [r.row, r.status, r.field ?? null])).toEqual([
      [2, 'ERROR', 'retail_price'],
      [3, 'ERROR', 'std_weight_g'],
      [4, 'ERROR', 'barcode'],
      [5, 'CREATED', null],
    ]);
    const [n4] = await e.db.q(`SELECT retail_price_per_kg::text AS kg FROM core.skus WHERE sku_code = $1`, [
      `${tag}-N4`,
    ]);
    expect(n4?.kg).toBe('45000');
    const acct = await runImport(
      await xlsx(SUPPLIER_COLUMNS, [
        {
          code: `${tag}-A`,
          name: 'x',
          type: 'FARM',
          account_number: Number('1234567890123456789'),
          account_holder: 'A',
        },
      ]),
      { type: 'SUPPLIER', mode: 'SKIP', dry_run: false },
    );
    expect(acct.report.rows[0]).toMatchObject({ status: 'ERROR', field: 'account_number' });

    // C3: dòng ĐẦU của danh mục mới lỗi (sau khi tạo danh mục trong savepoint) ⇒ dòng sau cùng danh mục vẫn nhập được
    const chain = await runImport(
      await xlsx(CATALOG_COLUMNS, [
        {
          category: `Mới ${tag} > Con`,
          product: 'SP mới',
          sku_code: `${tag}-C1`,
          name: 'lỗi',
          sale_unit_type: 'PACK_FIXED',
        },
        {
          category: `Mới ${tag} > Con`,
          product: 'SP mới',
          sku_code: `${tag}-C2`,
          name: 'đúng',
          sale_unit_type: 'WEIGHT',
        },
      ]),
      { mode: 'SKIP', dry_run: false },
    );
    expect(chain.report.rows.map((r) => r.status)).toEqual(['ERROR', 'CREATED']);

    // UPDATE đổi mã vạch đơn vị gốc
    const upd = await runImport(
      await xlsx(CATALOG_COLUMNS, [
        {
          category: `Mới ${tag} > Con`,
          product: 'SP mới',
          sku_code: `${tag}-C2`,
          name: 'đúng',
          sale_unit_type: 'WEIGHT',
          barcode: ean(7777),
        },
      ]),
      { mode: 'UPDATE', dry_run: false },
    );
    expect(upd.report.rows[0]?.status).toBe('UPDATED');
    const [bc] = await e.db.q(
      `SELECT u.barcode FROM core.sku_units u JOIN core.skus s ON s.id = u.sku_id WHERE s.sku_code = $1`,
      [`${tag}-C2`],
    );
    expect(bc?.barcode).toBe(ean(7777));
  }, 180_000);

  it('review vòng 1: .xlsm đổi tên phần, quan hệ OLE, sheet XML quá lớn, sheet đầu bị ẩn ⇒ từ chối', async () => {
    const rels = (extra = '') =>
      Buffer.from(
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          `${extra}</Relationships>`,
      );
    const ct = (wbType: string) =>
      Buffer.from(
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          `<Override PartName="/xl/workbook.xml" ContentType="${wbType}"/>` +
          '<Override PartName="/xl/dummy.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>',
      );
    const xlsm = buildZip([
      { name: '[Content_Types].xml', data: ct('application/vnd.ms-excel.sheet.macroEnabled.main+xml') },
      { name: '_rels/.rels', data: rels() },
      { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>') },
    ]);
    const r1 = await runImport(xlsm, { mode: 'SKIP', dry_run: true });
    expect([r1.status, r1.report.reason]).toEqual(['FAILED', 'ACTIVE_CONTENT']);
    const ole = buildZip([
      { name: '[Content_Types].xml', data: CONTENT_TYPES_XLSX },
      {
        name: '_rels/.rels',
        data: rels(
          '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="x.bin"/>',
        ),
      },
    ]);
    const r2 = await runImport(ole, { mode: 'SKIP', dry_run: true });
    expect([r2.status, r2.report.reason]).toEqual(['FAILED', 'ACTIVE_CONTENT']);
    // 11 MB XML nén tỉ lệ thấp (có nhiễu) — dưới trần 5 MB tải lên, vượt trần 10 MB giải nén mỗi mục
    const noisy = Buffer.alloc(11 * 1024 * 1024);
    for (let i = 0; i < noisy.length; i++) noisy[i] = i % 8 === 0 ? (i * 2654435761) >>> 24 : 0x41;
    const big = buildZip([
      { name: '[Content_Types].xml', data: CONTENT_TYPES_XLSX },
      { name: 'xl/worksheets/sheet1.xml', data: noisy },
    ]);
    expect(big.length).toBeLessThan(5 * 1024 * 1024);
    const r3 = await runImport(big, { mode: 'SKIP', dry_run: true });
    expect([r3.status, r3.report.reason]).toEqual(['FAILED', 'TOO_LARGE']);
    // sheet đầu bị ẩn
    const wb = new ExcelJS.Workbook();
    const hidden = wb.addWorksheet('Ẩn', { state: 'hidden' });
    hidden.addRow(CATALOG_COLUMNS.map((c) => `${c.label} (${c.key})`));
    wb.addWorksheet('Hiện').addRow(['x']);
    const r4 = await runImport(Buffer.from(await wb.xlsx.writeBuffer()), { mode: 'SKIP', dry_run: true });
    expect([r4.status, r4.report.reason]).toEqual(['FAILED', 'HIDDEN_SHEET']);
  }, 180_000);

  it('xuất NCC cho người chỉ có supplier:read (+ report:export): không có cột thông tin ngân hàng', async () => {
    const rd = await e.storeManager({ grants: ['supplier:read', 'report:export'] });
    const x = await rd.post('/admin/catalog-exports', { list: 'suppliers' });
    expect(x.status).toBe(201);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await (await fetch(x.body.url as string)).arrayBuffer());
    const head = JSON.stringify(wb.worksheets[0]?.getRow(1).values);
    expect(head).not.toContain('has_bank_account');
  }, 120_000);

  it('review vòng 2: bộ lọc phần chủ động — nháy đơn, thực thể, > trong giá trị, .rels lớn, macro sheet XLM ⇒ từ chối', async () => {
    const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const root = Buffer.from(
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    );
    const pkg = (extraRels: string, more: { name: string; data: Buffer }[] = []) =>
      buildZip([
        { name: '[Content_Types].xml', data: CONTENT_TYPES_XLSX },
        { name: '_rels/.rels', data: root },
        {
          name: 'xl/_rels/workbook.xml.rels',
          data: Buffer.from(
            `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${extraRels}</Relationships>`,
          ),
        },
        ...more,
      ]);
    const reason = async (buf: Buffer) => {
      try {
        await inspectXlsx(buf);
        return 'OK';
      } catch (err) {
        return err instanceof XlsxRejected ? err.reason : String(err);
      }
    };
    // mốc: quan hệ chuẩn ⇒ qua; oleObject nháy kép ⇒ chặn
    expect(await reason(pkg(`<Relationship Id="r2" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/>`))).toBe(
      'OK',
    );
    expect(await reason(pkg(`<Relationship Id="r2" Type="${REL}/oleObject" Target="x.bin"/>`))).toBe('ACTIVE_CONTENT');
    for (const rel of [
      `<Relationship Id='r2' Type='${REL}/oleObject' Target='x.bin'/>`, // nháy đơn
      `<Relationship Id="r2" Type="${REL}&#x2F;oleObject" Target="x.bin"/>`, // thực thể
      `<Relationship Id="a>b" Type="${REL}/oleObject" Target="x.bin"/>`, // > trong giá trị
      `<Relationship Id="r2" Type="${REL}/image" Target="\\\\evil\\x.png" TargetMode="External"/>`, // ảnh liên kết ngoài
      `<Relationship Id="r2" Type="http://schemas.microsoft.com/office/2006/relationships/xlMacrosheet" Target="m.xml"/>`,
      `<x:Relationship xmlns:x="http://schemas.openxmlformats.org/package/2006/relationships" Id="r2" Type="${REL}/oleObject" Target="x.bin"/>`,
    ])
      expect(await reason(pkg(rel))).toBe('ACTIVE_CONTENT');
    // .rels > 1 MB (đệm chú thích nhiễu, tỉ lệ nén thấp) ⇒ chặn, không bỏ qua
    const pad = Buffer.alloc(1100 * 1024);
    for (let i = 0; i < pad.length; i++) pad[i] = 0x61 + ((i * 2654435761) >>> 27);
    expect(
      await reason(pkg(`<Relationship Id="r2" Type="${REL}/worksheet" Target="s.xml"/>${pad.toString('latin1')}`)),
    ).toBe('ACTIVE_CONTENT');
    // macro sheet theo tên phần
    expect(await reason(pkg('', [{ name: 'xl/macrosheets/sheet1.xml', data: Buffer.from('<x/>') }]))).toBe(
      'ACTIVE_CONTENT',
    );
    // file Excel thật (exceljs, có hyperlink ra ngoài) vẫn qua
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('a');
    ws.addRow(['x']);
    // hyperlink có & và ' trong URL (Excel ghi &amp;) + ảnh (drawing+xml) vẫn qua (review bảo mật vòng 3 N5)
    ws.getCell('B1').value = { text: 'web', hyperlink: "https://example.com/?a=1&b=2&c=o'k" };
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    ws.addImage(wb.addImage({ buffer: png as unknown as ExcelJS.Buffer, extension: 'png' }), 'C3:D5');
    expect(await reason(Buffer.from(await wb.xlsx.writeBuffer()))).toBe('OK');
    // .RELS viết hoa (không được đọc nếu so phân biệt hoa thường) và mục trùng tên ⇒ chặn (N4)
    const ole = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r9" Type="${REL}/oleObject" Target="x.bin"/></Relationships>`;
    expect(await reason(pkg('', [{ name: 'xl/worksheets/_rels/sheet1.xml.RELS', data: Buffer.from(ole) }]))).toBe(
      'ACTIVE_CONTENT',
    );
    const dup = buildZip([
      { name: '[Content_Types].xml', data: CONTENT_TYPES_XLSX },
      { name: '_rels/.rels', data: root },
      { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(ole) },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: Buffer.from(
          '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>',
        ),
      },
    ]);
    expect(await reason(dup)).toBe('ACTIVE_CONTENT');
    // .rels UTF-16 (BOM FF FE) mang oleObject, không có & ⇒ chặn (N6); khai encoding khác UTF-8 ⇒ chặn
    const u16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(ole.replace('version="1.0"', 'version="1.0" encoding="UTF-16"'), 'utf16le'),
    ]);
    expect(await reason(pkg('', [{ name: 'xl/theme/_rels/theme1.xml.rels', data: u16 }]))).toBe('ACTIVE_CONTENT');
    expect(
      await reason(
        pkg('', [
          {
            name: 'xl/theme/_rels/theme1.xml.rels',
            data: Buffer.from(ole.replace('version="1.0"', 'version="1.0" encoding="ISO-8859-1"')),
          },
        ]),
      ),
    ).toBe('ACTIVE_CONTENT');
    // ='…' TRONG giá trị nháy kép (URL hyperlink) không bị chặn nhầm
    const wb2 = new ExcelJS.Workbook();
    const ws2 = wb2.addWorksheet('a');
    ws2.getCell('A1').value = { text: 'q', hyperlink: "https://example.com/?q='x'" };
    expect(await reason(Buffer.from(await wb2.xlsx.writeBuffer()))).toBe('OK');
  }, 60_000);

  it('chia lô: nhiều lô dùng chung danh mục mới; chạy thử không ghi; lỗi hệ thống ở lô 2 ⇒ FAILED + báo cáo lô 1', async () => {
    const proc = e.app.get(ImportProcessor);
    proc.batchSize = 3;
    try {
      const mk = (tag: string) =>
        xlsx(
          CATALOG_COLUMNS,
          Array.from({ length: 7 }, (_, i) => ({
            category: `Lô ${tag} > Con`,
            product: 'SP lô',
            sku_code: `${tag}-${i + 1}`,
            name: `Lô ${i + 1}`,
            sale_unit_type: 'WEIGHT',
          })),
        );
      const t1 = `LO${e.hex(2)}`;
      const dry = await runImport(await mk(t1), { mode: 'SKIP', dry_run: true });
      expect(dry.report).toMatchObject({ created: 7, errors: 0 });
      expect(await countSkus(`${t1}-`)).toBe(0);
      const real = await runImport(await mk(t1), { mode: 'SKIP', dry_run: false });
      expect(real).toMatchObject({ status: 'COMPLETED', ok_rows: 7 });
      const [cats] = await e.db.q(`SELECT count(*)::int AS n FROM core.categories WHERE name = $1`, [`Lô ${t1}`]);
      expect(cats?.n).toBe(1);

      const t2 = `LF${e.hex(2)}`;
      const anyProc = proc as unknown as { runBatch: (...a: unknown[]) => Promise<unknown> };
      const orig = anyProc.runBatch.bind(proc);
      let calls = 0;
      const spy = vi.spyOn(anyProc, 'runBatch').mockImplementation(async (...a: unknown[]) => {
        if (++calls === 2) throw new Error('giả lập lỗi hệ thống');
        return orig(...a);
      });
      try {
        const bad = await runImport(await mk(t2), { mode: 'SKIP', dry_run: false });
        expect(bad.status).toBe('FAILED');
        expect(bad.error).toMatch(/dòng Excel 4/);
        expect(bad).toMatchObject({ ok_rows: 3, total_rows: 7 });
        expect(bad.report.rows.map((r) => r.row)).toEqual([2, 3, 4]);
        expect(await countSkus(`${t2}-`)).toBe(3);
      } finally {
        spy.mockRestore();
      }

      // chỉ bước tổng kết lỗi (mọi lô đã commit) ⇒ FAILED kèm đủ báo cáo, thông điệp "không cần nhập lại"
      const t3 = `LZ${e.hex(2)}`;
      const anyFin = proc as unknown as { finish: (...a: unknown[]) => Promise<unknown> };
      const fin = anyFin.finish.bind(proc);
      let fcalls = 0;
      const fspy = vi.spyOn(anyFin, 'finish').mockImplementation(async (...a: unknown[]) => {
        if (++fcalls === 1) throw new Error('giả lập lỗi tổng kết');
        return fin(...a);
      });
      try {
        const z = await runImport(await mk(t3), { mode: 'SKIP', dry_run: false });
        expect(z.status).toBe('FAILED');
        expect(z.error).toMatch(/không cần nhập lại/);
        expect(z).toMatchObject({ ok_rows: 7, total_rows: 7 });
        expect(await countSkus(`${t3}-`)).toBe(7);
      } finally {
        fspy.mockRestore();
      }
    } finally {
      proc.batchSize = 500;
    }
  }, 180_000);

  it('worker thật: WorkerModule dựng được, consumer catalog-import chạy lượt từ sự kiện outbox', async () => {
    const tag = `WK${e.hex(2)}`;
    const file_id = await upload(
      await xlsx(CATALOG_COLUMNS, [
        { category: `DM ${tag}`, product: 'SP', sku_code: `${tag}-1`, name: 'Từ worker', sale_unit_type: 'WEIGHT' },
      ]),
    );
    const c = await su.post('/admin/imports', { type: 'CATALOG', file_id, mode_on_duplicate: 'SKIP', dry_run: false });
    const [ev] = await e.db.q(
      `SELECT id::text, event_type, schema_version, aggregate_type, aggregate_id::text, payload, occurred_at
       FROM integration.outbox WHERE aggregate_id = $1`,
      [c.body.id],
    );
    expect(ev?.event_type).toBe('catalog.import_requested');
    const w = await NestFactory.createApplicationContext(WorkerModule.forRoot(e.env), { logger: false });
    try {
      const consumers = w.get<EventConsumer[]>(EVENT_CONSUMERS);
      expect(consumers.find((x) => x.name === 'catalog-import')?.selfManaged).toBe(true);
      // qua ConsumerRunner thật (như OutboxWorker): consumer tự quản ⇒ runner không giữ transaction trong lúc lượt chạy
      // (review TS lát 5 C4), ghi processed_events sau khi xong; giao lại ⇒ bỏ qua
      const runner = new ConsumerRunner(w.get(PrismaService), consumers);
      const envelope = {
        event_id: ev?.id as string,
        event_type: ev?.event_type as string,
        schema_version: ev?.schema_version as number,
        aggregate_type: ev?.aggregate_type as string,
        aggregate_id: ev?.aggregate_id as string,
        occurred_at: (ev?.occurred_at as Date).toISOString(),
        payload: ev?.payload,
      };
      expect(await runner.process(envelope)).toEqual(['catalog-import']);
      expect(await runner.process(envelope)).toEqual([]);
    } finally {
      await w.close();
    }
    // kiểm qua DB: TransactionHost của @nestjs-cls/transactional là biến tĩnh — dựng worker CÙNG tiến trình ghi đè nó
    // (production: API và worker là hai tiến trình) ⇒ test này để CUỐI, không gọi API sau đó
    const [j] = await e.db.q(`SELECT status::text, ok_rows FROM core.import_jobs WHERE id = $1`, [c.body.id]);
    expect(j).toEqual({ status: 'COMPLETED', ok_rows: 1 });
    expect(await countSkus(`${tag}-`)).toBe(1);
  }, 120_000);
});
