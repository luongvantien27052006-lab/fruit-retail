import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AdminEnv, type Client, startAdminEnv } from '../test/helpers/admin-env';

// CP06 lát 7 — các màn sổ kho trên trang quản lý (API thật + next start + Chromium): tồn kho (số lượng + giá trị),
// điều chuyển trọn vòng (soạn → xuất → nhận → đóng), duyệt phiếu hủy có ảnh, lập phiếu dùng nội bộ, kiểm kê khớp.

async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => ok(p));
    });
  });
}

async function waitHttp(url: string, ms: number): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const r = await fetch(url, { redirect: 'manual' });
      if (r.status > 0) return;
    } catch {
      /* chưa lên */
    }
    if (Date.now() > end) throw new Error(`không lên: ${url}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

describe('trang quản lý — sổ kho (CP06 lát 7)', () => {
  let e: AdminEnv;
  let web: ChildProcess;
  let browser: Browser;
  let page: Page;
  let origin: string;
  let sm: Client & { storeId: string; userId: string };
  const cspViolations: string[] = [];
  const tag = `E${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const whName = `Kho tổng ${tag}`;
  const storeCode = `C${tag}`;
  const skuName = `Nho xanh ${tag}`;
  let shelf = '';
  let batchCode = '';
  let batchId = '';
  let skuId = '';

  beforeAll(async () => {
    e = await startAdminEnv();
    const q = e.db.q;
    const supplier = randomUUID();
    await q(`INSERT INTO core.suppliers (id, code, name, type) VALUES ($1, $2, 'Vườn', 'FARM')`, [supplier, `N${tag}`]);
    const wh = randomUUID();
    await q(`INSERT INTO core.warehouses (id, code, name) VALUES ($1, $2, $3)`, [wh, `K${tag}`, whName]);
    const whLoc = randomUUID();
    await q(
      `INSERT INTO core.locations (id, warehouse_id, type, code, name) VALUES ($1, $2, 'COLD_ROOM', 'LANH', 'Kho lạnh')`,
      [whLoc, wh],
    );
    const cat = randomUUID();
    await q(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${tag}`]);
    const prod = randomUUID();
    await q(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, 'Nho')`, [prod, cat]);
    skuId = randomUUID();
    await q(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type, shelf_life_days) VALUES ($1, $2, $3, $4, 'WEIGHT', 10)`,
      [skuId, prod, `${tag}-NHO`, skuName],
    );
    // 10 ki-lô-gam × 30.000 đ/kg = 300.000 đ ở kho lạnh
    const r = await e.master.post('/admin/receipts', {
      supplier_id: supplier,
      location_id: whLoc,
      lines: [{ sku_id: skuId, containers: 0, gross_g: 10000, invoice_price_per_kg: 30000 }],
    });
    expect(r.status).toBe(201);
    const d = await e.master.post(`/admin/receipts/${r.body.id as string}/complete`, { version: r.body.version });
    expect(d.status).toBe(200);
    const b = (d.body as { lines: { batch: { id: string; code: string } }[] }).lines[0]?.batch;
    batchId = b?.id as string;
    batchCode = b?.code as string;
    // cửa hàng + kệ bán (vị trí "đang vận chuyển" của cửa hàng do trigger tạo)
    const storeId = randomUUID();
    await q(`INSERT INTO core.stores (id, code, name) VALUES ($1, $2, $3)`, [storeId, storeCode, `Cửa hàng ${tag}`]);
    sm = await e.storeManager({ storeId });
    shelf = randomUUID();
    await q(`INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'SHELF', 'KE', 'Kệ bán')`, [
      shelf,
      storeId,
    ]);

    await e.app.listen(0, '127.0.0.1');
    const apiPort = (e.app.getHttpServer().address() as AddressInfo).port;
    const webPort = await freePort();
    origin = `http://localhost:${webPort}`;
    const dir = resolve(process.cwd(), '../admin-web');
    const built = statSync(resolve(dir, '.next/BUILD_ID')).mtimeMs;
    const newest = (p: string): number => {
      const st = statSync(p);
      if (!st.isDirectory()) return st.mtimeMs;
      return Math.max(0, ...readdirSync(p).map((n) => newest(resolve(p, n))));
    };
    const src = Math.max(...['app', 'lib', 'components', 'proxy.ts'].map((n) => newest(resolve(dir, n))));
    if (src > built)
      throw new Error('admin-web chưa build lại sau khi sửa — chạy pnpm --filter @fruit/admin-web build');
    web = spawn(process.execPath, [resolve(dir, 'node_modules/next/dist/bin/next'), 'start', '-p', String(webPort)], {
      cwd: dir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        API_INTERNAL_URL: `http://127.0.0.1:${apiPort}`,
        ADMIN_ORIGIN: origin,
        NEXT_TELEMETRY_DISABLED: '1',
      },
      stdio: 'ignore',
    });
    await waitHttp(`${origin}/login`, 60_000);
    browser = await chromium.launch();
    page = await (await browser.newContext()).newPage();
    page.on('console', (m) => {
      if (/Content.Security.Policy/i.test(m.text())) cspViolations.push(m.text());
    });
    page.on('dialog', (dlg) => void dlg.accept());

    await page.goto(`${origin}/login`);
    await page.fill('input[name=email]', e.masterLogin.email);
    await page.fill('input[name=password]', e.masterLogin.password);
    await page.click('button[type=submit]');
    await page.waitForURL(`${origin}/login/2fa`);
    await page.fill('input[name=code]', await e.masterTotp());
    await page.click('button[type=submit]');
    await page.waitForURL(`${origin}/`);
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
    web?.kill();
    await e?.close();
  });

  /** chọn vị trí trong một LocationPicker (nhãn có thể có tiền tố "Nơi xuất: …") */
  async function pickLocation(scope: ReturnType<Page['locator']>, prefix: string, owner: string, loc: string) {
    const ownerLabel = prefix ? `${prefix}: kho / cửa hàng` : 'Kho / cửa hàng';
    const locLabel = prefix ? `${prefix}: vị trí` : 'Vị trí';
    await scope.locator(`label:has-text("${ownerLabel}") select`).selectOption({ label: owner });
    const sel = scope.locator(`label:has-text("${locLabel}") select`);
    await sel.locator(`option:has-text("${loc}")`).waitFor({ state: 'attached' });
    await sel.selectOption({ label: loc });
  }
  const whOwner = `Kho tổng K${tag} — ${whName}`;
  const storeOwner = `Cửa hàng ${storeCode} — Cửa hàng ${tag}`;

  async function stockRow(text: string) {
    await page.goto(`${origin}/stock`);
    const f = page.locator('form[aria-label="Lọc tồn kho"]');
    await f.locator('input[name=q]').fill(batchCode);
    await f.locator('button[type=submit]').click();
    const row = page.locator('tbody tr', { hasText: text });
    await row.first().waitFor();
    return row.first();
  }

  it('tồn kho: thấy lô ở kho lạnh với số lượng và giá trị tồn', async () => {
    const row = await stockRow('Kho lạnh');
    await expect.poll(async () => row.innerText()).toContain('10 ki-lô-gam');
    expect(await row.innerText()).toContain('300.000 đ');
    expect(await row.innerText()).toContain(skuName);
  });

  it('điều chuyển: tạo → thêm mặt hàng → soạn → xuất → nhận → đóng; tồn chuyển sang kệ cửa hàng', async () => {
    await page.goto(`${origin}/transfers`);
    const f = page.locator('form:has(button:has-text("Tạo phiếu điều chuyển"))');
    await pickLocation(f, 'Nơi xuất', whOwner, 'LANH — Kho lạnh');
    await pickLocation(f, 'Nơi nhận', storeOwner, 'KE — Kệ bán');
    await f.locator('button[type=submit]').click();
    await page.locator('.notice:has-text("Đã tạo phiếu điều chuyển")').waitFor();

    const add = page.locator('form:has(button:has-text("Thêm mặt hàng"))');
    await add.locator('label:has-text("Tìm mặt hàng") input').fill(`${tag}-NHO`);
    await add.locator('button:has-text("Tìm")').click();
    await add.locator(`label:has-text("Mặt hàng") select option:has-text("${skuName}")`).waitFor({ state: 'attached' });
    await add.locator('label:has-text("Mặt hàng") select').selectOption({ label: `${tag}-NHO — ${skuName}` });
    await add.locator('input[name=g]').fill('2000');
    await add.locator('button:has-text("Thêm mặt hàng")').click();
    await page.locator('.notice:has-text("Đã thêm mặt hàng")').waitFor();
    await page.locator(`td.mono:has-text("${batchCode}")`).first().waitFor();

    await page.locator('button:has-text("Bắt đầu soạn hàng")').click();
    await page.locator('.notice:has-text("Đã chuyển sang soạn hàng")').waitFor();
    // ghi lượng xuất thực tế 1.950 gam
    const ship = page.locator('form:has(input[aria-label^="Khối lượng xuất"])').first();
    await ship.locator('input[name=g]').fill('1950');
    // gõ mà chưa ghi ⇒ không cho xuất (nếu không, xuất đúng lượng yêu cầu, bỏ số đã cân)
    await page.locator('button:has-text("Xuất hàng")').click();
    await page.locator('.error:has-text("lượng xuất đã gõ chưa ghi")').waitFor();
    await ship.locator('button:has-text("Ghi")').click();
    await page.locator('.notice:has-text("Đã ghi lượng xuất thực tế")').waitFor();
    await page.locator('button:has-text("Xuất hàng")').click();
    await page.locator('.notice:has-text("Đã xuất hàng")').waitFor();
    // nhận 1.900 gam (lệch 2,6% — dưới 10% không cần ảnh), có lý do
    await page.locator('input[aria-label^="Khối lượng nhận"]').fill('1900');
    await page.locator('input[aria-label^="Lý do lệch"]').fill('Hao khi vận chuyển');
    await page.locator('button:has-text("Ghi nhận nhận hàng")').click();
    await page.locator('.notice:has-text("Đã ghi nhận nhận hàng")').waitFor();
    await page.locator('button:has-text("Đóng phiếu")').click();
    await page.locator('.notice:has-text("Đã đóng phiếu")').waitFor();
    await page.locator('h2:has-text("Đã đóng")').waitFor();

    const shelfRow = await stockRow('Kệ bán');
    expect(await shelfRow.innerText()).toContain('1,9 ki-lô-gam');
    const whRow = await stockRow('Kho lạnh');
    expect(await whRow.innerText()).toContain('8,05 ki-lô-gam');
  });

  it('hủy hàng: phiếu của cửa hàng trưởng (có ảnh) chờ duyệt ⇒ Master xem ảnh rồi duyệt trên web', async () => {
    const fileId = randomUUID();
    const sha = randomBytes(32);
    await e.db.q(
      `INSERT INTO core.files (id, kind, mime, storage_key, final_key, declared_bytes, declared_sha256, bytes, sha256, status,
                               capture_source, captured_at, created_by, completed_at)
       VALUES ($1, 'PHOTO_SPOILAGE', 'image/jpeg', $2, $3, 100, $4, 100, $4, 'READY', 'CAMERA', now(), $5, now())`,
      [fileId, `files/t/${fileId}`, `final/t/${fileId}`, sha, sm.userId],
    );
    const c = await sm.post('/admin/spoilages', {
      location_id: shelf,
      reason_code: 'ROTTEN',
      lines: [{ batch_id: batchId, qty_g: 400 }],
    });
    expect(c.status).toBe(201);
    const p = await sm.post(`/admin/spoilages/${c.body.id as string}/photos`, {
      version: c.body.version,
      file_id: fileId,
    });
    expect(p.status).toBe(200);
    const s = await sm.post(`/admin/spoilages/${c.body.id as string}/submit`, { version: p.body.version });
    expect(s.body.status).toBe('PENDING_APPROVAL');

    await page.goto(`${origin}/spoilages`);
    const row = page.locator('tbody tr', { hasText: c.body.code as string });
    await row.waitFor();
    expect(await row.innerText()).toContain('Hỏng / thối');
    await row.locator('button:has-text("Mở")').click();
    // tải ảnh đi qua đường THEO PHIẾU (BFF → API); môi trường kiểm thử chưa cấu hình kho file ⇒ báo lỗi đó (đã qua kiểm quyền)
    await page.locator('li:has-text("Ảnh 1") button:has-text("Tải ảnh")').click();
    await page.locator('.error:has-text("Chưa cấu hình lưu trữ file")').waitFor();
    await page.locator('button:has-text("Duyệt")').click();
    await page.locator('.notice:has-text("Đã duyệt phiếu hủy")').waitFor();
    await page
      .locator(`h2:has-text("${c.body.code as string}")`)
      .filter({ hasText: 'Hoàn thành' })
      .waitFor();
    expect(await (await stockRow('Kệ bán')).innerText()).toContain('1,5 ki-lô-gam');
  });

  it('lát 7b: phiếu hủy tạm "lỗi nhà cung cấp" (có ảnh) ⇒ Master chuyển thành phiếu trả, ảnh đi theo', async () => {
    const fileId = randomUUID();
    const sha = randomBytes(32);
    await e.db.q(
      `INSERT INTO core.files (id, kind, mime, storage_key, final_key, declared_bytes, declared_sha256, bytes, sha256, status,
                               capture_source, captured_at, created_by, completed_at)
       VALUES ($1, 'PHOTO_SPOILAGE', 'image/jpeg', $2, $3, 100, $4, 100, $4, 'READY', 'CAMERA', now(), $5, now())`,
      [fileId, `files/t/${fileId}`, `final/t/${fileId}`, sha, sm.userId],
    );
    const c = await sm.post('/admin/spoilages', {
      location_id: shelf,
      reason_code: 'SUPPLIER_DEFECT',
      lines: [{ batch_id: batchId, qty_g: 300 }],
    });
    expect(c.status).toBe(201);
    const p = await sm.post(`/admin/spoilages/${c.body.id as string}/photos`, {
      version: c.body.version,
      file_id: fileId,
    });
    expect(p.status).toBe(200);

    await page.goto(`${origin}/spoilages`);
    await page.locator('label:has-text("Trạng thái") select').selectOption({ label: 'Phiếu tạm' });
    await page.locator('button:has-text("Lọc")').click();
    const row = page.locator('tbody tr', { hasText: c.body.code as string });
    await row.locator('button:has-text("Mở")').click();
    await page.locator('button:has-text("Chuyển thành phiếu trả nhà cung cấp")').click();
    const note = page.locator('.notice:has-text("Đã chuyển")');
    await note.waitFor();
    const retCode = /phiếu trả (\S+)/.exec(await note.innerText())?.[1] ?? '';
    expect(retCode).not.toBe('');
    await row.waitFor({ state: 'detached' });

    await page.goto(`${origin}/supplier-returns`);
    await page.locator(`button[aria-label="Mở phiếu trả ${retCode}"]`).click();
    await page.locator('h3:has-text("Ảnh hàng lỗi")').waitFor();
    await page.locator('li:has-text("Ảnh 1") button:has-text("Tải ảnh")').click();
    await page.locator('.error:has-text("Chưa cấu hình lưu trữ file")').waitFor();
    // phiếu trả còn tạm ⇒ tồn chưa đổi
    expect(await (await stockRow('Kệ bán')).innerText()).toContain('1,5 ki-lô-gam');
  });

  it('dùng nội bộ: Master lập phiếu trưng bày ở kệ, gửi duyệt ⇒ chờ người khác duyệt', async () => {
    await page.goto(`${origin}/internal-uses`);
    const f = page.locator('form[aria-label="Lập phiếu dùng nội bộ"]');
    await pickLocation(f, '', storeOwner, 'KE — Kệ bán');
    await f.locator('label:has-text("Mục đích") select').selectOption({ label: 'Trưng bày / trang trí' });
    await f.locator('label:has-text("Tìm lô có tồn") input').fill(batchCode);
    await f.locator('button:has-text("Tìm")').click();
    await f.locator(`label:has-text("Lô") select option:has-text("${batchCode}")`).waitFor({ state: 'attached' });
    await f.locator('label:has-text("Lô") select').selectOption({ index: 1 });
    await f.locator('input[name=g]').fill('200');
    await f.locator('button:has-text("Tạo phiếu tạm")').click();
    await page.locator('.notice:has-text("Đã tạo phiếu dùng nội bộ")').waitFor();
    await page.locator('button:has-text("Gửi duyệt")').click();
    await page.locator('.notice:has-text("Đã gửi duyệt")').waitFor();
    await page.locator('h2', { hasText: 'Chờ duyệt' }).waitFor();
  });

  it('kiểm kê: phiếu ở kho lạnh (tắt đếm mù), đếm khớp sổ ⇒ gửi là hoàn thành; không lỗi chính sách bảo mật nội dung', async () => {
    await page.goto(`${origin}/stocktakes`);
    const f = page.locator('form[aria-label="Lập phiếu kiểm"]');
    await pickLocation(f, '', whOwner, 'LANH — Kho lạnh');
    await f.locator('input[name=blind]').uncheck();
    await f.locator('button[type=submit]').click();
    await page.locator('.notice:has-text("Đã tạo phiếu kiểm")').waitFor();
    const line = page.locator('tbody tr', { hasText: batchCode });
    await line.waitFor();
    expect(await line.innerText()).toContain('8,05 ki-lô-gam');
    await line.locator('input[name=g]').fill('8050');
    await line.locator('button:has-text("Ghi")').click();
    await page.locator('.notice:has-text("Đã ghi số đếm")').waitFor();
    await page.locator('button:has-text("Gửi phiếu kiểm")').click();
    await page.locator('.notice:has-text("đã hoàn thành")').waitFor();
    expect(cspViolations).toEqual([]);
  });
});
