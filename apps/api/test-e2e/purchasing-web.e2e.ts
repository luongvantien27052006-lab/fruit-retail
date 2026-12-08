import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AdminEnv, startAdminEnv } from '../test/helpers/admin-env';

// CP05 lát 5 — màn nhập hàng / lô hàng qua BFF (API thật + next start + Chromium). Cổng lát 5: nhận hàng ⇒ thấy lô + tồn;
// lô chờ giá ⇒ Master nhập giá trên màn Lô hàng. Thêm: chi phí nhập trên phiếu, in tem lô trong iframe sandbox.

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

describe('trang quản lý — nhập hàng, lô, tem lô (CP05 lát 5)', () => {
  let e: AdminEnv;
  let web: ChildProcess;
  let browser: Browser;
  let ctx: BrowserContext;
  let page: Page;
  let origin: string;
  const cspViolations: string[] = [];
  const tag = `E${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const supplierName = `Vườn nho ${tag}`;
  const whName = `Kho tổng ${tag}`;
  const skuName = `Nho xanh ${tag}`;
  let skuId = '';

  beforeAll(async () => {
    e = await startAdminEnv();
    // dữ liệu nền: nhà cung cấp, kho tổng + vị trí, loại thùng, mặt hàng (luồng tạo đã có test riêng ở CP04)
    const q = e.db.q;
    await q(`INSERT INTO core.suppliers (id, code, name, type) VALUES ($1, $2, $3, 'FARM')`, [
      randomUUID(),
      `N${tag}`,
      supplierName,
    ]);
    const wh = randomUUID();
    await q(`INSERT INTO core.warehouses (id, code, name) VALUES ($1, $2, $3)`, [wh, `K${tag}`, whName]);
    await q(
      `INSERT INTO core.locations (id, warehouse_id, type, code, name) VALUES ($1, $2, 'COLD_ROOM', 'LANH', 'Kho lạnh')`,
      [randomUUID(), wh],
    );
    await q(`INSERT INTO core.container_types (id, code, name, tare_g) VALUES ($1, $2, 'Thùng 5 ki-lô-gam', 200)`, [
      randomUUID(),
      `T${tag}`,
    ]);
    await q(`INSERT INTO core.container_types (id, code, name, tare_g) VALUES ($1, $2, 'Sọt tre', 500)`, [
      randomUUID(),
      `S${tag}`,
    ]);
    const cat = randomUUID();
    await q(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${tag}`]);
    const prod = randomUUID();
    await q(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, 'Nho')`, [prod, cat]);
    skuId = randomUUID();
    await q(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type, shelf_life_days) VALUES ($1, $2, $3, $4, 'WEIGHT', 10)`,
      [skuId, prod, `${tag}-NHO`, skuName],
    );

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
    ctx = await browser.newContext();
    page = await ctx.newPage();
    page.on('console', (m) => {
      if (/Content.Security.Policy/i.test(m.text())) cspViolations.push(m.text());
    });
    page.on('dialog', (d) => void d.accept());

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

  /** tạo phiếu tạm trên màn Nhập hàng (nhà cung cấp + kho tổng + vị trí) */
  async function newReceipt() {
    await page.goto(`${origin}/purchasing`);
    const f = page.locator('form:has(button:has-text("Tạo phiếu nhận"))');
    await f.locator('select[name=supplier_id]').selectOption({ label: `N${tag} — ${supplierName}` });
    await f.locator('label:has-text("Kho / cửa hàng") select').selectOption({ label: `Kho tổng K${tag} — ${whName}` });
    await f.locator('select[name=location_id] option:has-text("Kho lạnh")').waitFor({ state: 'attached' });
    await f.locator('select[name=location_id]').selectOption({ label: 'LANH — Kho lạnh' });
    await f.locator('button[type=submit]').click();
    await page.locator('.notice:has-text("Đã tạo phiếu")').waitFor();
  }

  /** thêm dòng 3 thùng "5 ki-lô-gam" cân cả bì 15.220 gam; giá theo kg (trống = chờ giá) */
  async function addCrateLine(pricePerKg?: number) {
    const f = page.locator('form:has(button:has-text("Thêm dòng"))');
    await f.locator('label:has-text("Tìm mặt hàng") input').fill(`${tag}-NHO`);
    await f.locator('button:has-text("Tìm")').click();
    await f.locator(`label:has-text("Mặt hàng") select option:has-text("${skuName}")`).waitFor({ state: 'attached' });
    await f.locator('label:has-text("Mặt hàng") select').selectOption({ label: `${tag}-NHO — ${skuName}` });
    await f.locator('select[name=container_type_id]').selectOption({ label: 'Thùng 5 ki-lô-gam — bì 200 gam' });
    await f.locator('input[name=containers]').fill('3');
    await f.locator('input[name=gross_g]').fill('15220');
    if (pricePerKg) {
      await f.locator('label:has-text("Kiểu giá nhập") select').selectOption('kg');
      await f.locator('input[name=price]').fill(String(pricePerKg));
    }
    await f.locator('button:has-text("Thêm dòng")').click();
    await page.locator('.notice:has-text("Đã thêm dòng")').waitFor();
  }

  it('nhận hàng: 3 thùng ⇒ tịnh 14,62 ki-lô-gam; chi phí xe lạnh; hoàn thành ⇒ thấy lô + tồn +14.620 gam; in tem lô', async () => {
    await newReceipt();
    await addCrateLine(50000);
    await page.locator('td:has-text("14,62 ki-lô-gam")').first().waitFor();
    await page.locator('td:has-text("731.000 đ")').waitFor();

    const cost = page.locator('form:has(button:has-text("Thêm chi phí"))');
    await cost.locator('label:has-text("Loại chi phí") select').selectOption({ label: 'Cước xe lạnh' });
    await cost.locator('input[name=amount]').fill('500.000');
    await cost.locator('button[type=submit]').click();
    await page.locator('.notice:has-text("Đã thêm chi phí nhập")').waitFor();

    await page.click('button:has-text("Hoàn thành phiếu")');
    await page.locator('.notice:has-text("Đã hoàn thành phiếu")').waitFor();
    const code =
      (
        await page
          .locator('td .mono', { hasText: /^B\d{6}-\d+$/ })
          .first()
          .textContent()
      )?.trim() ?? '';
    expect(code).toMatch(/^B\d{6}-\d+$/);
    const [b] = await e.db.q(
      `SELECT b.id, b.invoice_amount::int AS inv, b.landed_extra_amount::int AS landed, s.on_hand_g::int AS g
         FROM core.inventory_batches b JOIN core.stock_balances s ON s.batch_id = b.id WHERE b.code = $1`,
      [code],
    );
    expect(b).toMatchObject({ inv: 731000, landed: 500000, g: 14620 });

    // chi phí đến muộn: lần gửi đầu máy chủ đã ghi nhưng câu trả lời bị mất ⇒ bấm lại ⇒ vẫn chỉ MỘT khoản (cùng id khoản)
    let dropped = false;
    await page.route('**/bff/api/admin/receipts/*/costs', async (route) => {
      if (dropped) return route.continue();
      dropped = true;
      await route.fetch(); // máy chủ xử lý xong
      await route.abort('failed'); // trình duyệt không nhận được trả lời
    });
    const late = page.locator('form:has(button:has-text("Thêm chi phí đến muộn"))');
    await late.locator('label:has-text("Loại chi phí") select').selectOption({ label: 'Bốc xếp' });
    await late.locator('input[name=amount]').fill('100.000');
    await late.locator('select[name=method]').selectOption('NET_WEIGHT');
    await late.locator('button[type=submit]').click();
    await page.locator('.error').first().waitFor();
    await late.locator('button[type=submit]').click();
    await page.locator('.notice:has-text("Đã thêm chi phí nhập")').waitFor();
    await page.unroute('**/bff/api/admin/receipts/*/costs');
    const [cnt] = await e.db.q(
      `SELECT count(*)::int AS n FROM core.landed_cost_entries e JOIN core.goods_receipt_lines l ON l.receipt_id = e.receipt_id
         JOIN core.inventory_batches b ON b.receipt_line_id = l.id WHERE b.code = $1 AND e.type_code = 'BOC_XEP'`,
      [code],
    );
    expect(cnt).toEqual({ n: 1 });

    // tem lô: trang HTML trong iframe sandbox có mã lô
    await page.click('button:has-text("Tạo trang tem lô")');
    const frame = page.frameLocator('iframe.labels');
    await frame.locator(`.code:has-text("${code}")`).waitFor();
    await frame.locator('svg').first().waitFor();
    expect(await page.locator('iframe.labels').getAttribute('sandbox')).toBe('allow-same-origin allow-modals');
    expect(cspViolations).toEqual([]);
  });

  it('lô chờ giá: nhận không giá ⇒ màn Lô hàng lọc "Chờ giá" ⇒ Master nhập giá ⇒ lô hết chờ giá', async () => {
    await newReceipt();
    await addCrateLine();
    // sửa dòng: đổi cả bì ⇒ tịnh mới; đổi loại thùng không sửa bì ⇒ bì chuẩn của loại mới (3 × 500 gam)
    await page.click('button[aria-label="Sửa dòng 1"]');
    const ed = page.locator('form:has(button:has-text("Lưu dòng"))');
    await ed.locator('input[name=gross_g]').fill('15320');
    await ed.locator('button:has-text("Lưu dòng")').click();
    await page.locator('.notice:has-text("Đã sửa dòng 1")').waitFor();
    await page.locator('td:has-text("14,72 ki-lô-gam")').first().waitFor();
    await page.click('button[aria-label="Sửa dòng 1"]');
    await ed.locator('select[name=container_type_id]').selectOption({ label: 'Sọt tre — bì 500 gam' });
    await ed.locator('button:has-text("Lưu dòng")').click();
    await page.locator('.notice:has-text("Đã sửa dòng 1")').waitFor();
    await page.locator('td:has-text("13,82 ki-lô-gam")').first().waitFor();
    await page.click('button:has-text("Hoàn thành phiếu")');
    await page.locator('.notice:has-text("Đã hoàn thành phiếu")').waitFor();
    const code =
      (
        await page
          .locator('td .mono', { hasText: /^B\d{6}-\d+$/ })
          .first()
          .textContent()
      )?.trim() ?? '';
    await page.locator('td:has-text("Chờ giá")').first().waitFor();

    await page.goto(`${origin}/batches`);
    const row = page.locator(`tr:has(td.mono:text-is("${code}"))`);
    await row.locator('button:has-text("Nhập giá")').click();
    const f = page.locator('form:has(button:has-text("Lưu giá"))');
    await f.locator('input[name=value]').fill('40.000');
    await f.locator('button:has-text("Lưu giá")').click();
    await page.locator(`.notice:has-text("Đã nhập giá lô ${code}")`).waitFor();
    // đang lọc "Chờ giá" ⇒ lô rời danh sách
    await page.locator(`td.mono:text-is("${code}")`).waitFor({ state: 'detached' });
    const [b] = await e.db.q(`SELECT status, invoice_amount::int AS inv FROM core.inventory_batches WHERE code = $1`, [
      code,
    ]);
    expect(b).toEqual({ status: 'ACTIVE', inv: 552800 }); // 13.820 gam × 40.000 đ/kg
    expect(cspViolations).toEqual([]);
  });
});
