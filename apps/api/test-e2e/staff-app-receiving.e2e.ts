import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enrollmentCodeHash, newEnrollmentCode } from '../src/auth/device-proof';
import { ARGON_PROFILES, hashSecret } from '../src/auth/password';
import { type AdminEnv, startAdminEnv } from '../test/helpers/admin-env';

// CP05 lát 6b — staff app Flutter chạy THẬT trên Windows với API local, máy đặt ở KHO TỔNG: đăng ký bằng mã ghi danh của
// kho → Master kích hoạt bằng mã ghép đọc từ màn hình → nhân viên kho đăng nhập → nhận hàng 3 thùng "5 ki-lô-gam" cân cả bì
// 15.220 gam → hoàn thành ⇒ lô chờ giá + tồn +14.620 gam (T27 qua app thật).
// Chạy: pnpm --filter @fruit/api test:e2e -- staff-app-receiving (chỉ trên Windows có Flutter).
const run = process.platform === 'win32' && process.env['SKIP_FLUTTER_E2E'] !== '1';

describe.runIf(run)('staff app Windows thật — nhận hàng ở kho tổng (CP05 lát 6b)', () => {
  let e: AdminEnv;
  let coord = '';
  const tag = randomBytes(2).toString('hex').toUpperCase();

  beforeAll(async () => {
    e = await startAdminEnv();
    await e.app.listen(0, '127.0.0.1');
    coord = mkdtempSync(join(tmpdir(), 'frtest-receiving-'));
  }, 300_000);
  afterAll(async () => {
    await e?.close();
    if (coord) rmSync(coord, { recursive: true, force: true });
  });

  it('đăng ký máy kho → kích hoạt → PIN → nhận hàng → hoàn thành ⇒ lô + tồn', async () => {
    const q = e.db.q;
    const wh = randomUUID();
    await q(`INSERT INTO core.warehouses (id, code, name) VALUES ($1, $2, 'Kho tổng E2E')`, [wh, `K${tag}`]);
    await q(
      `INSERT INTO core.locations (id, warehouse_id, type, code, name) VALUES ($1, $2, 'COLD_ROOM', 'LANH', 'Kho lạnh')`,
      [randomUUID(), wh],
    );
    await q(`INSERT INTO core.suppliers (id, code, name, type) VALUES ($1, $2, 'Vườn E2E', 'FARM')`, [
      randomUUID(),
      `N${tag}`,
    ]);
    await q(`INSERT INTO core.container_types (id, code, name, tare_g) VALUES ($1, $2, 'Thùng 5 ki-lô-gam', 200)`, [
      randomUUID(),
      `T${tag}`,
    ]);
    const cat = randomUUID();
    await q(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${tag}`]);
    const prod = randomUUID();
    await q(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, 'Nho')`, [prod, cat]);
    await q(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type, shelf_life_days) VALUES ($1, $2, $3, 'Nho xanh', 'WEIGHT', 10)`,
      [randomUUID(), prod, `E2E-${tag}`],
    );
    const enroll = newEnrollmentCode();
    await q(
      `INSERT INTO core.pos_enrollment_codes (id, warehouse_id, code_hash, created_by, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '30 minutes')`,
      [randomUUID(), wh, Buffer.from(enrollmentCodeHash(enroll)), e.masterId],
    );
    const staffId = randomUUID();
    const staffCode = `NV${tag}`;
    const pin = '246813';
    await q(`INSERT INTO core.users (id, type, pin_hash) VALUES ($1, 'STAFF', $2)`, [
      staffId,
      await hashSecret(pin, ARGON_PROFILES.PASSWORD),
    ]);
    await q(`INSERT INTO core.staff (user_id, staff_code, full_name) VALUES ($1, $2, 'Nhân viên kho E2E')`, [
      staffId,
      staffCode,
    ]);
    await q(
      `INSERT INTO core.user_role_assignments (id, user_id, role, scope_type, scope_id) VALUES ($1, $2, 'WAREHOUSE_STAFF', 'WAREHOUSE', $3)`,
      [randomUUID(), staffId, wh],
    );

    const apiPort = (e.app.getHttpServer().address() as AddressInfo).port;
    const dir = resolve(process.cwd(), '../staff_app');
    // shell (flutter.bat) cần quote từng tham số — không để dấu cách / ký tự đặc biệt làm hỏng dòng lệnh
    const quote = (a: string) => `"${a.replace(/"/g, '')}"`;
    const flutter = spawn(
      'flutter',
      [
        'test',
        'integration_test/live_receiving_test.dart',
        '-d',
        'windows',
        `--dart-define=API_BASE_URL=http://127.0.0.1:${apiPort}`,
        `--dart-define=COORD_DIR=${coord}`,
        `--dart-define=ENROLL_CODE=${enroll}`,
        `--dart-define=STAFF_CODE=${staffCode}`,
        `--dart-define=STAFF_PIN=${pin}`,
        `--dart-define=SUPPLIER_LABEL=N${tag} — Vườn E2E`,
        '--dart-define=LOCATION_LABEL=LANH — Kho lạnh',
        `--dart-define=SKU_CODE=E2E-${tag}`,
        '--dart-define=CONTAINER_LABEL=Thùng 5 ki-lô-gam — bì 200 gam',
      ].map(quote),
      { cwd: dir, shell: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const killTree = () => {
      if (flutter.exitCode === null && flutter.pid) spawn('taskkill', ['/T', '/F', '/PID', String(flutter.pid)]);
    };
    try {
      let out = '';
      flutter.stdout.on('data', (d: Buffer) => (out += d.toString()));
      flutter.stderr.on('data', (d: Buffer) => (out += d.toString()));
      const exited = new Promise<number>((ok) => flutter.on('exit', (c) => ok(c ?? 1)));
      const pairingFile = join(coord, 'pairing.txt');
      const end = Date.now() + 8 * 60_000; // lần đầu build Windows có thể lâu
      while (!existsSync(pairingFile)) {
        if (Date.now() > end || flutter.exitCode !== null)
          throw new Error(`app chưa tới bước mã ghép:\n${out.slice(-4000)}`);
        await new Promise((r) => setTimeout(r, 500));
      }
      const [deviceId, pairing] = readFileSync(pairingFile, 'utf8').split('\n');
      const [pend] = await q(`SELECT status, store_id, warehouse_id FROM core.pos_devices WHERE id = $1`, [deviceId]);
      expect(pend).toMatchObject({ status: 'PENDING', store_id: null, warehouse_id: wh });
      const a = await e.master.post(`/admin/pos-devices/${deviceId}/activate`, { pairing_code: pairing });
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      writeFileSync(join(coord, 'activated.txt'), 'ok');

      const code = await exited;
      expect(code, out.slice(-6000)).toBe(0);
      const batchCode = readFileSync(join(coord, 'done.txt'), 'utf8').trim();
      const [b] = await q(
        `SELECT b.status, b.qty_in_g::int AS g, s.on_hand_g::int AS bal, r.status AS receipt
           FROM core.inventory_batches b JOIN core.stock_balances s ON s.batch_id = b.id
           JOIN core.goods_receipt_lines l ON l.id = b.receipt_line_id JOIN core.goods_receipts r ON r.id = l.receipt_id
          WHERE b.code = $1`,
        [batchCode],
      );
      // nhân viên kho không có quyền giá ⇒ lô chờ giá; tồn +14.620 gam
      expect(b).toEqual({ status: 'PENDING_COST', g: 14620, bal: 14620, receipt: 'COMPLETED' });
    } finally {
      killTree();
    }
  }, 600_000);
});
