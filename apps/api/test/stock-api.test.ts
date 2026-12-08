import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AdminEnv, type Client, startAdminEnv } from './helpers/admin-env';
import { schemaErrors } from './helpers/contract';

// CP06 lát 7 — danh sách tồn kho theo (vị trí, lô): phạm vi stock:read, giá trị tồn chỉ khi có purchase_price:read,
// giá trị không gồm phần đã vào chi phí (COST_EXPENSE), lô chờ giá ⇒ null, phân trang theo con trỏ.
type Row = {
  location: { id: string };
  batch: { id: string; code: string };
  sku: { id: string };
  on_hand_g: number;
  on_hand_units: number;
  value?: number | null;
};
type Page = { items: Row[]; next_after: string | null };

describe('Tồn kho (CP06 lát 7)', () => {
  let e: AdminEnv;
  let sm: Client & { storeId: string; userId: string };
  let whLoc: string;
  let shelf: string;
  let grape: string;
  let priced: string;
  let pending: string;

  beforeAll(async () => {
    e = await startAdminEnv();
    const q = e.db.q;
    const supplier = randomUUID();
    await q(`INSERT INTO core.suppliers (id, code, name, type) VALUES ($1, $2, 'Vườn', 'FARM')`, [
      supplier,
      `N${e.hex()}`,
    ]);
    const wh = randomUUID();
    await q(`INSERT INTO core.warehouses (id, code, name) VALUES ($1, $2, 'Kho tổng')`, [wh, `K${e.hex()}`]);
    whLoc = randomUUID();
    await q(
      `INSERT INTO core.locations (id, warehouse_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`,
      [whLoc, wh],
    );
    const cat = randomUUID();
    await q(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${e.hex()}`]);
    const prod = randomUUID();
    await q(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, 'Nho')`, [prod, cat]);
    grape = randomUUID();
    await q(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type, shelf_life_days) VALUES ($1, $2, $3, 'Nho xanh', 'WEIGHT', 10)`,
      [grape, prod, `G-${e.hex()}`],
    );
    const receive = async (g: number, price?: number) => {
      const r = await e.master.post('/admin/receipts', {
        supplier_id: supplier,
        location_id: whLoc,
        lines: [{ sku_id: grape, containers: 0, gross_g: g, ...(price ? { invoice_price_per_kg: price } : {}) }],
      });
      expect(r.status).toBe(201);
      const d = await e.master.post(`/admin/receipts/${r.body.id as string}/complete`, { version: r.body.version });
      expect(d.status).toBe(200);
      return (d.body as { lines: { batch: { id: string } }[] }).lines[0]?.batch.id as string;
    };
    priced = await receive(10000, 30000); // 10 kg × 30.000 đ = 300.000 đ
    pending = await receive(4000);
    sm = await e.storeManager();
    shelf = randomUUID();
    await q(`INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'SHELF', 'KE', 'Kệ')`, [
      shelf,
      sm.storeId,
    ]);
  }, 300_000);
  afterAll(async () => {
    await e?.close();
  });

  const list = async (c: Client, qs: string) => {
    const r = await c.get(`/admin/stock?${qs}`);
    expect(r.status).toBe(200);
    expect(schemaErrors('StockList', r.body)).toEqual([]);
    return r.body as Page;
  };

  it('Master: số lượng và giá trị tồn theo lô; lô chờ giá ⇒ giá trị null; lọc theo vị trí / mặt hàng / từ khóa', async () => {
    const p = await list(e.master, `location_id=${whLoc}`);
    const a = p.items.find((x) => x.batch.id === priced);
    const b = p.items.find((x) => x.batch.id === pending);
    expect(a).toMatchObject({ on_hand_g: 10000, value: 300000 });
    expect(b).toMatchObject({ on_hand_g: 4000, value: null });
    const bySku = await list(e.master, `sku_id=${grape}`);
    expect(bySku.items.map((x) => x.batch.id).sort()).toEqual([priced, pending].sort());
    const byCode = await list(e.master, `q=${encodeURIComponent(a?.batch.code ?? '')}`);
    expect(byCode.items.map((x) => x.batch.id)).toEqual([priced]);
  });

  it('giá trị tồn gồm điều chỉnh giá vốn, không gồm phần đã vào chi phí', async () => {
    const mv = async (type: string, cost: number) =>
      e.db.q(
        `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, cost_amount,
           source_type, source_id, created_by)
         VALUES ($1, current_date, $2, $3, $4, $5, 0, $6, 'test', $7, $8)`,
        [randomUUID(), whLoc, priced, grape, type, cost, randomUUID(), e.masterId],
      );
    await mv('COST_ADJUST', 1000);
    await mv('COST_EXPENSE', 50000);
    const r = (await list(e.master, `location_id=${whLoc}`)).items.find((x) => x.batch.id === priced);
    expect(r).toMatchObject({ on_hand_g: 10000, value: 301000 });
  });

  it('phạm vi: cửa hàng trưởng không thấy kho tổng, không thấy giá trị tồn; hết hàng ẩn trừ khi include_zero', async () => {
    const own = await list(sm, '');
    expect(own.items.every((x) => x.location.id !== whLoc)).toBe(true);
    expect(own.items.every((x) => !('value' in x))).toBe(true);
    const other = await list(sm, `location_id=${whLoc}`);
    expect(other.items).toEqual([]);
    await e.db.q(`INSERT INTO core.stock_balances (location_id, batch_id, sku_id, on_hand_g) VALUES ($1, $2, $3, 0)`, [
      shelf,
      priced,
      grape,
    ]);
    expect((await list(sm, '')).items).toEqual([]);
    const z = await list(sm, 'include_zero=true');
    expect(z.items.map((x) => [x.location.id, x.batch.id, x.on_hand_g])).toEqual([[shelf, priced, 0]]);
  });

  it('đếm mù: lô trên phiếu kiểm mù còn mở ⇒ người không duyệt kiểm kê (thu ngân) không thấy số tồn; người duyệt / Master thấy', async () => {
    await e.db.q(
      `INSERT INTO core.stock_balances (location_id, batch_id, sku_id, on_hand_g) VALUES ($1, $2, $3, 1500)
       ON CONFLICT (location_id, batch_id) DO UPDATE SET on_hand_g = 1500`,
      [shelf, pending, grape],
    );
    const cashier = await e.storeManager({ storeId: sm.storeId });
    // đổi vai trò: thêm thu ngân, thu hồi cửa hàng trưởng (quyền đọc lại mỗi request)
    await e.db.q(
      `INSERT INTO core.user_role_assignments (id, user_id, role, scope_type, scope_id) VALUES ($1, $2, 'CASHIER', 'STORE', $3)`,
      [randomUUID(), cashier.userId, sm.storeId],
    );
    await e.db.q(
      `UPDATE core.user_role_assignments SET revoked_at = now(), revoked_by = $2 WHERE user_id = $1 AND role = 'STORE_MANAGER'`,
      [cashier.userId, e.masterId],
    );
    const row = async (c: Client) => (await list(c, `location_id=${shelf}`)).items.find((x) => x.batch.id === pending);
    expect(await row(cashier)).toMatchObject({ on_hand_g: 1500, blind_count: false });
    const st = await e.master.post('/admin/stocktakes', { location_id: shelf, blind: true });
    expect(st.status, JSON.stringify(st.body)).toBe(201);
    expect(await row(cashier)).toMatchObject({ on_hand_g: null, on_hand_units: null, blind_count: true });
    // tìm theo mã lô cũng không lộ
    const byCode = await list(cashier, `q=${encodeURIComponent((await row(e.master))?.batch.code ?? '')}`);
    expect(byCode.items.every((x) => x.on_hand_g === null)).toBe(true);
    expect(await row(sm)).toMatchObject({ on_hand_g: 1500, blind_count: false }); // cửa hàng trưởng duyệt được
    expect(await row(e.master)).toMatchObject({ on_hand_g: 1500, blind_count: false, value: null });
    // bán hết lô giữa lúc kiểm mù ⇒ dòng vẫn hiện (ẩn số), không lộ sổ bằng 0 qua việc biến mất
    const setBal = (g: number) =>
      e.db.q(`UPDATE core.stock_balances SET on_hand_g = $3 WHERE location_id = $1 AND batch_id = $2`, [
        shelf,
        pending,
        g,
      ]);
    await setBal(0);
    expect(await row(cashier)).toMatchObject({ on_hand_g: null, blind_count: true });
    await setBal(1500);
    // xóa phiếu tạm ⇒ thấy lại
    const del = await e.master.delete(`/admin/stocktakes/${st.body.id as string}`);
    expect(del.status, JSON.stringify(del.body)).toBeLessThan(300);
    expect(await row(cashier)).toMatchObject({ on_hand_g: 1500, blind_count: false });
  });

  it('phân trang theo con trỏ; con trỏ sai ⇒ 400', async () => {
    const one = await list(e.master, `sku_id=${grape}&limit=1`);
    expect(one.items).toHaveLength(1);
    expect(one.next_after).toBeTruthy();
    const two = await list(e.master, `sku_id=${grape}&limit=1&after=${one.next_after as string}`);
    expect(two.items).toHaveLength(1);
    expect(two.items[0]?.batch.id).not.toBe(one.items[0]?.batch.id);
    expect((await e.master.get('/admin/stock?after=abc')).status).toBe(400);
    expect((await e.master.get('/admin/stock?bogus=1')).status).toBe(400);
  });
});
