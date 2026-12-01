import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeEnrollmentCode, proofMessage } from '../src/auth/device-proof';
import { ARGON_PROFILES, hashSecret } from '../src/auth/password';
import { type AdminEnv, startAdminEnv } from './helpers/admin-env';
import { schemaErrors } from './helpers/contract';

// CP05 lát 6a (NC-42) — máy tính bảng đặt ở KHO TỔNG: Master tạo mã ghi danh cho kho ⇒ máy đăng ký ⇒ kích hoạt ⇒ nhân viên
// kho (vai trò phạm vi kho đó) đăng nhập mã số cá nhân ⇒ nhận hàng vào kho. Không thao tác cửa hàng; nhân viên không có
// vai trò ở kho không đăng nhập được; kho lưu trữ ⇒ phiên chết.
describe('máy tính bảng ở kho tổng (CP05 lát 6a)', () => {
  let e: AdminEnv;
  let wh: string;
  let whLoc: string;
  let supplierId: string;
  let grape: string;
  const err = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];

  beforeAll(async () => {
    e = await startAdminEnv();
    const q = e.db.q;
    wh = randomUUID();
    await q(`INSERT INTO core.warehouses (id, code, name) VALUES ($1, $2, 'Kho tổng')`, [wh, `K${e.hex()}`]);
    whLoc = randomUUID();
    await q(
      `INSERT INTO core.locations (id, warehouse_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`,
      [whLoc, wh],
    );
    supplierId = randomUUID();
    await q(`INSERT INTO core.suppliers (id, code, name, type) VALUES ($1, $2, 'Vườn', 'FARM')`, [
      supplierId,
      `N${e.hex()}`,
    ]);
    const cat = randomUUID();
    await q(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${e.hex()}`]);
    const prod = randomUUID();
    await q(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, 'Nho')`, [prod, cat]);
    grape = randomUUID();
    await q(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type, shelf_life_days) VALUES ($1, $2, $3, 'Nho', 'WEIGHT', 10)`,
      [grape, prod, `G-${e.hex()}`],
    );
  }, 300_000);
  afterAll(async () => {
    await e?.close();
  });

  /** máy mới: cặp khóa Ed25519 + chữ ký thiết bị */
  function newDevice() {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const id = randomUUID();
    const pub = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
    const proof = (purpose: 'register' | 'pin', binding: string) => {
      const ts = Math.floor(Date.now() / 1000);
      const nonce = randomBytes(16).toString('base64url');
      return {
        ts,
        nonce,
        signature: sign(null, proofMessage(purpose, id, ts, nonce, binding), privateKey).toString('base64url'),
      };
    };
    return { id, pub, proof };
  }
  /** nhân viên với mã số cá nhân + vai trò theo phạm vi */
  async function staff(role: string, scopeType: 'WAREHOUSE' | 'STORE', scopeId: string) {
    const userId = randomUUID();
    const code = `NV${e.hex()}`;
    await e.db.q(`INSERT INTO core.users (id, type, pin_hash) VALUES ($1, 'STAFF', $2)`, [
      userId,
      await hashSecret('246813', ARGON_PROFILES.PASSWORD),
    ]);
    await e.db.q(`INSERT INTO core.staff (user_id, staff_code, full_name) VALUES ($1, $2, $2)`, [userId, code]);
    await e.db.q(
      `INSERT INTO core.user_role_assignments (id, user_id, role, scope_type, scope_id) VALUES ($1, $2, $3, $4, $5)`,
      [randomUUID(), userId, role, scopeType, scopeId],
    );
    return code;
  }
  /** Master tạo mã cho kho ⇒ máy đăng ký ⇒ Master kích hoạt */
  async function warehouseDevice() {
    const ec = await e.master.post('/admin/pos-devices/enrollment-codes', { warehouse_id: wh });
    expect(ec.status).toBe(201);
    expect(schemaErrors('PosEnrollmentCodeResponse', ec.body)).toEqual([]);
    expect(ec.body).toMatchObject({ store_id: null, warehouse_id: wh });
    const d = newDevice();
    const reg = await e
      .http()
      .post('/v1/auth/devices/register')
      .set('X-Device-Id', d.id)
      .send({
        enrollment_code: ec.body.code,
        name: 'Máy tính bảng kho',
        platform: 'android',
        public_key: d.pub,
        device_proof: d.proof('register', `${normalizeEnrollmentCode(ec.body.code as string)}\n${d.pub}`),
      });
    expect(reg.status).toBe(201);
    // máy kho không gắn quầy
    const withRegister = await e.master.post(`/admin/pos-devices/${d.id}/activate`, {
      pairing_code: reg.body.pairing_code,
      register_id: randomUUID(),
    });
    expect(err(withRegister)).toEqual([400, 'INVALID_REQUEST']);
    const act = await e.master.post(`/admin/pos-devices/${d.id}/activate`, { pairing_code: reg.body.pairing_code });
    expect(act.status).toBe(200);
    expect(schemaErrors('PosDevice', act.body)).toEqual([]);
    expect(act.body).toMatchObject({ store_id: null, warehouse_id: wh, status: 'ACTIVE' });
    return d;
  }
  async function pin(d: ReturnType<typeof newDevice>, code: string) {
    return e
      .http()
      .post('/v1/auth/pin')
      .set('X-Device-Id', d.id)
      .send({ staff_code: code, pin: '246813', device_proof: d.proof('pin', code) });
  }
  const as = (token: string, deviceId: string) => {
    const h = (t: ReturnType<ReturnType<AdminEnv['http']>['get']>) =>
      t.set('Authorization', `Bearer ${token}`).set('X-Device-Id', deviceId);
    return {
      get: (u: string) => h(e.http().get(`/v1${u}`)),
      post: (u: string, b: object) => h(e.http().post(`/v1${u}`)).send(b),
    };
  };

  it('nhân viên kho đăng nhập trên máy của kho ⇒ nhận hàng vào kho; không thao tác cửa hàng', async () => {
    const d = await warehouseDevice();
    const code = await staff('WAREHOUSE_STAFF', 'WAREHOUSE', wh);
    const login = await pin(d, code);
    expect(login.status).toBe(200);
    const c = as(login.body.access_token as string, d.id);
    const r = await c.post('/admin/receipts', {
      supplier_id: supplierId,
      location_id: whLoc,
      lines: [{ sku_id: grape, containers: 0, gross_g: 5000 }],
    });
    expect(r.status).toBe(201);
    const done = await c.post(`/admin/receipts/${r.body.id}/complete`, { version: r.body.version });
    expect(done.status).toBe(200);
    expect(done.body.lines[0].batch.status).toBe('PENDING_COST'); // nhân viên kho không có quyền giá nhập
    // vị trí cửa hàng ⇒ ngoài phạm vi máy kho
    const store = randomUUID();
    await e.db.q(`INSERT INTO core.stores (id, code, name) VALUES ($1, $2, $2)`, [store, `S${e.hex()}`]);
    const shop = randomUUID();
    await e.db.q(
      `INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`,
      [shop, store],
    );
    expect(err(await c.post('/admin/receipts', { supplier_id: supplierId, location_id: shop }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    const list = await c.get('/admin/receipts');
    expect((list.body as { items: { id: string }[] }).items.map((x) => x.id)).toContain(r.body.id);
  });

  it('nhân viên không có vai trò ở kho (cửa hàng trưởng) không đăng nhập được máy kho; kho lưu trữ ⇒ phiên chết', async () => {
    const d = await warehouseDevice();
    const store = randomUUID();
    await e.db.q(`INSERT INTO core.stores (id, code, name) VALUES ($1, $2, $2)`, [store, `S${e.hex()}`]);
    const manager = await staff('STORE_MANAGER', 'STORE', store);
    expect((await pin(d, manager)).status).toBe(401);
    // nhân viên kho KHÁC (phạm vi kho khác) cũng không
    const other = randomUUID();
    await e.db.q(`INSERT INTO core.warehouses (id, code, name) VALUES ($1, $2, 'Kho khác')`, [other, `K${e.hex()}`]);
    expect((await pin(d, await staff('WAREHOUSE_STAFF', 'WAREHOUSE', other))).status).toBe(401);
    // kho lưu trữ ⇒ phiên đang mở chết
    const code = await staff('WAREHOUSE_STAFF', 'WAREHOUSE', wh);
    const login = await pin(d, code);
    expect(login.status).toBe(200);
    const c = as(login.body.access_token as string, d.id);
    expect((await c.get('/admin/receipts')).status).toBe(200);
    await e.db.q(`UPDATE core.warehouses SET archived_at = now() WHERE id = $1`, [wh]);
    try {
      expect(err(await c.get('/admin/receipts'))).toEqual([401, 'SESSION_REVOKED']);
    } finally {
      await e.db.q(`UPDATE core.warehouses SET archived_at = NULL WHERE id = $1`, [wh]);
    }
  });

  it('mã ghi danh: đúng một nơi đặt máy; kho ngoài phạm vi / không có ⇒ 404; danh sách thiết bị có máy kho', async () => {
    expect(
      err(await e.master.post('/admin/pos-devices/enrollment-codes', { warehouse_id: wh, store_id: randomUUID() })),
    ).toEqual([400, 'INVALID_REQUEST']);
    expect(err(await e.master.post('/admin/pos-devices/enrollment-codes', { warehouse_id: randomUUID() }))).toEqual([
      404,
      'RESOURCE_NOT_FOUND',
    ]);
    // cửa hàng trưởng có quyền thiết bị ở cửa hàng mình — không tạo mã cho kho tổng
    const sm = await e.storeManager();
    expect(err(await sm.post('/admin/pos-devices/enrollment-codes', { warehouse_id: wh }))).toEqual([
      404,
      'RESOURCE_NOT_FOUND',
    ]);
    const list = await e.master.get('/admin/pos-devices');
    expect((list.body as { items: { warehouse_id: string | null }[] }).items.some((x) => x.warehouse_id === wh)).toBe(
      true,
    );
    // DB: đúng một nơi đặt máy
    await expect(
      e.db.q(
        `INSERT INTO core.pos_enrollment_codes (id, code_hash, created_by, expires_at) VALUES ($1, $2, $3, now() + interval '5 minutes')`,
        [randomUUID(), randomBytes(32), e.masterId],
      ),
    ).rejects.toThrow(/pos_enrollment_codes_owner/);
  });

  it('cửa hàng trưởng không kích hoạt / thu hồi / thấy máy kho; mất vai trò kho ⇒ phiên chết; chỉ quyền cấp riêng không đăng nhập; kho còn máy không lưu trữ được', async () => {
    const d = await warehouseDevice();
    const sm = await e.storeManager({ grants: ['device:write'] });
    expect(err(await sm.post(`/admin/pos-devices/${d.id}/revoke`, { reason: 'thử thu hồi' }))).toEqual([
      404,
      'RESOURCE_NOT_FOUND',
    ]);
    const smList = await sm.get('/admin/pos-devices');
    expect((smList.body as { items: { id: string }[] }).items.map((x) => x.id)).not.toContain(d.id);
    // mất vai trò ở kho giữa phiên ⇒ request kế tiếp: phiên chết
    const code = await staff('WAREHOUSE_STAFF', 'WAREHOUSE', wh);
    const login = await pin(d, code);
    expect(login.status).toBe(200);
    const c = as(login.body.access_token as string, d.id);
    await e.db.q(
      `UPDATE core.user_role_assignments SET revoked_at = now(), revoked_by = $2
        WHERE user_id = (SELECT user_id FROM core.staff WHERE staff_code = $1)`,
      [code, e.masterId],
    );
    expect(err(await c.get('/admin/receipts'))).toEqual([401, 'SESSION_REVOKED']);
    // chỉ có quyền cấp riêng phạm vi kho (không vai trò) ⇒ không đăng nhập được
    const grantOnly = `NV${e.hex()}`;
    const uid = randomUUID();
    await e.db.q(`INSERT INTO core.users (id, type, pin_hash) VALUES ($1, 'STAFF', $2)`, [
      uid,
      await hashSecret('246813', ARGON_PROFILES.PASSWORD),
    ]);
    await e.db.q(`INSERT INTO core.staff (user_id, staff_code, full_name) VALUES ($1, $2, $2)`, [uid, grantOnly]);
    await e.db.q(
      `INSERT INTO core.user_permission_grants (id, user_id, permission_code, scope_type, scope_id, granted_by)
       VALUES ($1, $2, 'receipt:create', 'WAREHOUSE', $3, $4)`,
      [randomUUID(), uid, wh, e.masterId],
    );
    expect((await pin(d, grantOnly)).status).toBe(401);
    // kho còn máy tính bảng đang hoạt động ⇒ không lưu trữ được; thu hồi máy rồi mới lưu trữ
    const arch = await e.master.patch(`/admin/warehouses/${wh}`, { archived: true });
    expect(err(arch)).toEqual([422, 'CATALOG_RULE_VIOLATION']);
  });
});
