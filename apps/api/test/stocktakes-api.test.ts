import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AdminEnv, type Client, startAdminEnv } from './helpers/admin-env';
import { schemaErrors } from './helpers/contract';

// CP06 lát 4 — kiểm kê (§5.7, §2.3): T20 (hao 2,1% / định mức 3% ⇒ tự duyệt), T21 (hao 9% ⇒ giải trình + duyệt),
// T28 (hủy phiếu đã hoàn thành ⇒ bút toán đảo), T30 (hủy ngay khi kiểm ⇒ phiếu hủy tạm liên kết, không tính hao hụt).
type Line = {
  id: string;
  batch: { id: string };
  sku: { id: string };
  book_g: number | null;
  counted_g: number | null;
  counted_units?: number | null;
  variance_units?: number | null;
  variance_g: number | null;
  within_norm: boolean | null;
  group: string;
};
type St = {
  id: string;
  code: string;
  version: number;
  status: string;
  can_see_book: boolean;
  summary: Record<string, number | null>;
  spoilages: { id: string; code: string; status: string }[];
  lines: Line[];
};

describe('Kiểm kê (CP06 lát 4)', () => {
  let e: AdminEnv;
  let sm: Client & { storeId: string; userId: string };
  let shelf: string;
  let supplier: string;
  let cat: string;
  const err = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];

  beforeAll(async () => {
    e = await startAdminEnv();
    supplier = randomUUID();
    await e.db.q(`INSERT INTO core.suppliers (id, code, name, type) VALUES ($1, $2, 'Vườn', 'FARM')`, [
      supplier,
      `N${e.hex()}`,
    ]);
    cat = randomUUID();
    await e.db.q(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${e.hex()}`]);
    sm = await e.storeManager();
    shelf = await shelfOf(sm.storeId);
  }, 300_000);
  afterAll(async () => {
    await e?.close();
  });

  async function shelfOf(storeId: string) {
    const id = randomUUID();
    await e.db.q(`INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'SHELF', 'KE', 'Kệ')`, [
      id,
      storeId,
    ]);
    return id;
  }
  /** mặt hàng cân, định mức hao hụt 3%/tuần */
  async function sku(name: string, type = 'WEIGHT') {
    const prod = randomUUID();
    await e.db.q(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, $3)`, [prod, cat, name]);
    const id = randomUUID();
    await e.db.q(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type, shelf_life_days, shrink_norm_bps_week)
       VALUES ($1, $2, $3, $4, $5::core."SaleUnitType", 10, 300)`,
      [id, prod, `S-${e.hex()}`, name, type],
    );
    return id;
  }
  /** nhập thẳng vào kệ cửa hàng: g gam, giá theo kg */
  async function stock(loc: string, skuId: string, g: number, perKg: number, units?: number) {
    const r = await e.master.post('/admin/receipts', {
      supplier_id: supplier,
      location_id: loc,
      lines: [{ sku_id: skuId, containers: 0, gross_g: g, invoice_price_per_kg: perKg, ...(units ? { units } : {}) }],
    });
    expect(r.status).toBe(201);
    const d = await e.master.post(`/admin/receipts/${r.body.id as string}/complete`, { version: r.body.version });
    expect(d.status).toBe(200);
    return (d.body as { lines: { batch: { id: string } }[] }).lines[0]?.batch.id as string;
  }
  const bal = async (loc: string, batch: string) =>
    Number(
      (
        await e.db.q(`SELECT on_hand_g::int AS g FROM core.stock_balances WHERE location_id = $1 AND batch_id = $2`, [
          loc,
          batch,
        ])
      )[0]?.['g'] ?? 0,
    );
  const start = async (c: Client, loc: string, skuIds: string[]) => {
    const r = await c.post('/admin/stocktakes', { location_id: loc, sku_ids: skuIds });
    expect(r.status).toBe(201);
    expect(schemaErrors('Stocktake', r.body)).toEqual([]);
    return r.body as St;
  };
  const count = async (c: Client, s: St, line: Line, g: number, explanation?: string) => {
    const r = await c.patch(`/admin/stocktakes/${s.id}/lines/${line.id}`, {
      version: s.version,
      counted_g: g,
      ...(explanation ? { explanation } : {}),
    });
    expect(r.status).toBe(200);
    return r.body as St;
  };

  it('T20: nho hao 2,1% với định mức 3% ⇒ gửi là tự hoàn thành, ghi "hao hụt tự nhiên"', async () => {
    const grape = await sku('Nho');
    const b = await stock(shelf, grape, 10000, 60000);
    let s = await start(sm, shelf, [grape]);
    expect(s.code).toMatch(/^KK\d{6}-\d+$/);
    expect(s.lines.map((l) => [l.batch.id, l.book_g])).toEqual([[b, 10000]]);
    s = await count(sm, s, s.lines[0] as Line, 9790);
    const done = await sm.post(`/admin/stocktakes/${s.id}/submit`, { version: s.version });
    expect(done.status).toBe(200);
    expect(schemaErrors('Stocktake', done.body)).toEqual([]);
    const d = done.body as St;
    expect(d.status).toBe('COMPLETED');
    expect(d.lines[0]).toMatchObject({ variance_g: -210, within_norm: true });
    expect(await bal(shelf, b)).toBe(9790);
    const m = await e.db.q(
      `SELECT qty_g::int AS g, cost_amount::int AS v, reason_code FROM core.stock_movements
        WHERE source_id = $1 AND movement_type = 'STOCKTAKE_ADJ'`,
      [s.id],
    );
    expect(m).toEqual([{ g: -210, v: -12600, reason_code: 'NATURAL_SHRINK' }]);

    // T28: hủy phiếu đã hoàn thành — chỉ Master; đảo ⇒ tồn về như trước khi kiểm
    expect(err(await sm.post(`/admin/stocktakes/${s.id}/cancel`, { version: d.version, reason: 'Kiểm nhầm' }))).toEqual(
      [403, 'ACTION_FORBIDDEN'],
    );
    const c = await e.master.post(`/admin/stocktakes/${s.id}/cancel`, { version: d.version, reason: 'Kiểm nhầm kệ' });
    expect(c.status).toBe(200);
    expect(c.body.status).toBe('CANCELLED');
    expect(await bal(shelf, b)).toBe(10000);
    expect(await e.db.q(`SELECT * FROM core.stock_reconcile()`)).toEqual([]);
  });

  it('T21: cherry hao 9% ⇒ bắt buộc giải trình + chờ duyệt; người tạo không tự duyệt; người khác duyệt trong hạn mức', async () => {
    const cherry = await sku('Cherry');
    const b = await stock(shelf, cherry, 5000, 300000);
    let s = await start(sm, shelf, [cherry]);
    s = await count(sm, s, s.lines[0] as Line, 4550);
    expect(err(await sm.post(`/admin/stocktakes/${s.id}/submit`, { version: s.version }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    s = (
      await sm.patch(`/admin/stocktakes/${s.id}/lines/${(s.lines[0] as Line).id}`, {
        version: s.version,
        explanation: 'Cherry chín nhanh do kho lạnh hỏng 1 ngày',
      })
    ).body as St;
    const sub = await sm.post(`/admin/stocktakes/${s.id}/submit`, { version: s.version });
    expect(sub.status).toBe(200);
    expect(sub.body.status).toBe('PENDING_APPROVAL');
    expect(await bal(shelf, b)).toBe(5000); // chưa duyệt ⇒ chưa điều chỉnh
    // người tạo không tự duyệt
    expect(err(await sm.post(`/admin/stocktakes/${s.id}/approve`, { version: sub.body.version }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    const ok = await e.master.post(`/admin/stocktakes/${s.id}/approve`, { version: sub.body.version });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('COMPLETED');
    expect(await bal(shelf, b)).toBe(4550);

    // vượt hạn mức cửa hàng trưởng (≤ 1.000.000đ hoặc ≤ 2%): 450 g × 3.000.000đ/kg = 1.350.000đ, 9% ⇒ cửa hàng trưởng bị chặn
    const lux = await sku('Cherry hảo hạng');
    await stock(shelf, lux, 5000, 3000000);
    let m = await start(e.master, shelf, [lux]);
    m = await count(e.master, m, m.lines[0] as Line, 4550, 'Hỏng do vận chuyển');
    const ms = await e.master.post(`/admin/stocktakes/${m.id}/submit`, { version: m.version });
    expect(ms.body.status).toBe('PENDING_APPROVAL');
    expect(err(await sm.post(`/admin/stocktakes/${m.id}/approve`, { version: ms.body.version }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    // trả về phiếu tạm để đếm lại
    const rj = await sm.post(`/admin/stocktakes/${m.id}/reject`, {
      version: ms.body.version,
      reason: 'Đếm lại kệ dưới',
    });
    expect(rj.status).toBe(200);
    expect(rj.body.status).toBe('DRAFT');
  });

  it('giá lô đổi giữa lúc gửi và lúc duyệt ⇒ ghi sổ theo giá lúc duyệt; người không xem được giá nhập không thấy giá trị từng dòng', async () => {
    const pom = await sku('Lựu');
    const r = await e.master.post('/admin/receipts', {
      supplier_id: supplier,
      location_id: shelf,
      lines: [{ sku_id: pom, containers: 0, gross_g: 10000 }], // chờ giá
    });
    expect(r.status).toBe(201);
    const d = await e.master.post(`/admin/receipts/${r.body.id as string}/complete`, { version: r.body.version });
    const b = (d.body as { lines: { batch: { id: string } }[] }).lines[0]?.batch.id as string;
    let s = await start(sm, shelf, [pom]);
    s = await count(sm, s, s.lines[0] as Line, 8000, 'Hỏng 2 kg');
    const sub = await sm.post(`/admin/stocktakes/${s.id}/submit`, { version: s.version });
    expect(sub.body.status).toBe('PENDING_APPROVAL');
    // Master nhập giá lô khi phiếu đang chờ duyệt: 10 kg × 100.000đ = 1.000.000đ
    const v = (await e.db.q(`SELECT version FROM core.inventory_batches WHERE id = $1`, [b]))[0]?.['version'];
    const c = await e.master.post(`/admin/batches/${b}/cost`, { version: v, price_per_kg: 100000 });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    const ok = await e.master.post(`/admin/stocktakes/${s.id}/approve`, { version: sub.body.version });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const mv = await e.db.q(
      `SELECT qty_g::int AS g, cost_amount::int AS cost FROM core.stock_movements
        WHERE source_id = $1 AND movement_type = 'STOCKTAKE_ADJ'`,
      [s.id],
    );
    expect(mv).toEqual([{ g: -2000, cost: -200000 }]);
    // giá trị còn ở kệ = 8 kg × 100.000đ
    const [val] = await e.db.q(
      `SELECT SUM(cost_amount)::int AS v FROM core.stock_movements
        WHERE batch_id = $1 AND location_id = $2 AND movement_type <> 'COST_EXPENSE'`,
      [b, shelf],
    );
    expect(val?.['v']).toBe(800000);
    expect(await e.db.q(`SELECT * FROM core.stock_reconcile()`)).toEqual([]);
    // cửa hàng trưởng (thấy sổ, không có quyền xem giá nhập): giá trị từng dòng để trống
    const seen = (await sm.get(`/admin/stocktakes/${s.id}`)).body as St;
    expect(seen.lines.every((l) => (l as Record<string, unknown>)['variance_value'] === null)).toBe(true);
  });

  it('T30: "hủy ngay" 0,4 kg dập ⇒ phiếu hủy tạm liên kết; 0,4 kg không tính vào hao hụt', async () => {
    const mango = await sku('Xoài');
    const b = await stock(shelf, mango, 10000, 40000);
    let s = await start(sm, shelf, [mango]);
    const line = s.lines[0] as Line;
    const sp = await sm.post(`/admin/stocktakes/${s.id}/lines/${line.id}/spoil`, {
      version: s.version,
      qty_g: 400,
      reason_code: 'DAMAGED_TRANSPORT',
    });
    expect(sp.status).toBe(200);
    s = sp.body as St;
    expect(s.spoilages).toEqual([
      expect.objectContaining({ code: expect.stringMatching(/^HH\d{6}-\d+$/), status: 'DRAFT' }),
    ]);
    const log = await e.db.q(
      `SELECT l.stocktake_id, l.reason_code, x.qty_g::int AS g FROM core.spoilage_logs l
         JOIN core.spoilage_lines x ON x.spoilage_id = l.id WHERE l.id = $1`,
      [s.spoilages[0]?.id],
    );
    expect(log).toEqual([{ stocktake_id: s.id, reason_code: 'DAMAGED_TRANSPORT', g: 400 }]);
    // còn lại đếm được 9.600 g ⇒ khớp (0,4 kg hủy ngay không thành lệch)
    s = await count(sm, s, line, 9600);
    expect(s.lines[0]).toMatchObject({ variance_g: 0, group: 'MATCHED' });
    const done = await sm.post(`/admin/stocktakes/${s.id}/submit`, { version: s.version });
    expect(done.body.status).toBe('COMPLETED');
    expect(await bal(shelf, b)).toBe(10000); // phiếu hủy tạm chưa duyệt ⇒ chưa trừ (lát 5)
    expect(await e.db.q(`SELECT count(*)::int AS n FROM core.stock_movements WHERE source_id = $1`, [s.id])).toEqual([
      { n: 0 },
    ]);
  });

  it('đếm mù: người chỉ có quyền đếm không thấy tồn sổ / lệch, không lọc Khớp / Lệch; người duyệt thấy', async () => {
    const counter = await e.storeManager({ grants: ['stocktake:create'] });
    // chỉ còn vai trò thu ngân (không có quyền duyệt kiểm kê) + quyền đếm cấp riêng
    await e.db.q(
      `INSERT INTO core.user_role_assignments (id, user_id, role, scope_type, scope_id) VALUES ($1, $2, 'CASHIER', 'STORE', $3)`,
      [randomUUID(), counter.userId, counter.storeId],
    );
    await e.db.q(
      `UPDATE core.user_role_assignments SET revoked_at = now(), revoked_by = $2 WHERE user_id = $1 AND role = 'STORE_MANAGER'`,
      [counter.userId, e.masterId],
    );
    const loc = await shelfOf(counter.storeId);
    const kiwi = await sku('Kiwi');
    await stock(loc, kiwi, 3000, 50000);
    let s = await start(counter, loc, [kiwi]);
    expect(s.can_see_book).toBe(false);
    expect(s.lines[0]).toMatchObject({ book_g: null, variance_g: null, group: 'UNCOUNTED' });
    s = await count(counter, s, s.lines[0] as Line, 2900);
    expect(s.lines[0]).toMatchObject({ counted_g: 2900, variance_g: null, group: 'COUNTED' });
    expect(s.summary).toEqual({ all: 1, matched: null, variance: null, uncounted: 0 });
    expect(err(await counter.get(`/admin/stocktakes/${s.id}?group=VARIANCE`))).toEqual([400, 'INVALID_REQUEST']);
    const asMaster = (await e.master.get(`/admin/stocktakes/${s.id}?group=VARIANCE`)).body as St;
    expect(asMaster.lines.map((l) => l.variance_g)).toEqual([-100]);
    // cửa hàng khác không thấy phiếu
    expect(err(await sm.get(`/admin/stocktakes/${s.id}`))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    // người đếm mù không tắt được đếm mù, không sửa số đã đếm (dò tồn sổ)
    expect(err(await counter.post('/admin/stocktakes', { location_id: loc, blind: false }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    expect(
      err(
        await counter.patch(`/admin/stocktakes/${s.id}/lines/${(s.lines[0] as Line).id}`, {
          version: s.version,
          counted_g: 3000,
        }),
      ),
    ).toEqual([403, 'ACTION_FORBIDDEN']);
    // hao 3,3% > định mức 3%, chưa giải trình: người đếm mù gửi KHÔNG nhận danh sách lô lệch — phiếu đi chờ duyệt
    const sub = await counter.post(`/admin/stocktakes/${s.id}/submit`, { version: s.version });
    expect(sub.status).toBe(200);
    expect(sub.body).toMatchObject({ status: 'PENDING_APPROVAL', can_see_book: false, variance_value: null });
    expect((sub.body as St).lines[0]).toMatchObject({ book_g: null, variance_g: null, within_norm: null });
    expect((await counter.get(`/admin/stocktakes/${s.id}`)).body).toMatchObject({ can_see_book: false });
    // người duyệt không duyệt được lô ngoài định mức chưa giải trình ⇒ trả về; người đếm ghi giải trình (được), gửi lại
    expect(err(await e.master.post(`/admin/stocktakes/${s.id}/approve`, { version: sub.body.version }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    const rj = await e.master.post(`/admin/stocktakes/${s.id}/reject`, {
      version: sub.body.version,
      reason: 'Ghi giải trình',
    });
    expect(rj.status).toBe(200);
    const ex = await counter.patch(`/admin/stocktakes/${s.id}/lines/${(s.lines[0] as Line).id}`, {
      version: rj.body.version,
      explanation: 'Kiwi khô héo',
    });
    expect(ex.status).toBe(200);
    expect((ex.body as St).lines[0]).toMatchObject({ counted_g: 2900, book_g: null });
    const sub2 = await counter.post(`/admin/stocktakes/${s.id}/submit`, { version: ex.body.version });
    const ok = await e.master.post(`/admin/stocktakes/${s.id}/approve`, { version: sub2.body.version });
    expect(ok.status).toBe(200);
    expect((await counter.get(`/admin/stocktakes/${s.id}`)).body).toMatchObject({
      status: 'COMPLETED',
      can_see_book: true,
    });
  });

  it('bốn mắt + chồng phiếu + lệch thừa: người đã đếm không duyệt; một lô một phiếu mở; thừa hàng phải duyệt', async () => {
    const pear = await sku('Lê');
    const b = await stock(shelf, pear, 4000, 40000);
    let s = await start(sm, shelf, [pear]);
    // lô đang trên phiếu mở ⇒ không tạo phiếu thứ hai chứa lô đó
    expect(err(await e.master.post('/admin/stocktakes', { location_id: shelf, sku_ids: [pear] }))).toEqual([
      409,
      'INVALID_STATE_TRANSITION',
    ]);
    // lệch THỪA (trong 3% nhưng vẫn ngoài định mức theo §5.7) ⇒ người thấy sổ bị bắt giải trình
    s = await count(e.master, s, s.lines[0] as Line, 4050);
    expect(err(await sm.post(`/admin/stocktakes/${s.id}/submit`, { version: s.version }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    s = (
      await sm.patch(`/admin/stocktakes/${s.id}/lines/${(s.lines[0] as Line).id}`, {
        version: s.version,
        explanation: 'Cân lệch',
      })
    ).body as St;
    const sub = await sm.post(`/admin/stocktakes/${s.id}/submit`, { version: s.version });
    expect(sub.body).toMatchObject({ status: 'PENDING_APPROVAL' });
    expect(schemaErrors('Stocktake', sub.body)).toEqual([]);
    expect((sub.body as St).lines[0]).toMatchObject({ variance_g: 50, within_norm: false });
    // Master đã đếm dòng ⇒ không duyệt (dịch vụ + trigger cơ sở dữ liệu)
    expect(err(await e.master.post(`/admin/stocktakes/${s.id}/approve`, { version: sub.body.version }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    await expect(
      e.db.q(`UPDATE core.stocktakes SET status = 'COMPLETED', approved_by = $2, completed_by = $2 WHERE id = $1`, [
        s.id,
        e.masterId,
      ]),
    ).rejects.toThrow(/người duyệt không được là người đã đếm/);
    expect(await bal(shelf, b)).toBe(4000);
  });

  it('kiểm dồn nhiều phiếu liền nhau không cộng thêm định mức: phiếu thứ hai hao 2,9% phải duyệt', async () => {
    const plum = await sku('Mận');
    const b = await stock(shelf, plum, 10000, 40000);
    let s = await start(sm, shelf, [plum]);
    s = await count(sm, s, s.lines[0] as Line, 9710);
    expect((await sm.post(`/admin/stocktakes/${s.id}/submit`, { version: s.version })).body.status).toBe('COMPLETED');
    let t = await start(sm, shelf, [plum]);
    t = await count(sm, t, t.lines[0] as Line, 9430, 'Hao tiếp');
    const sub = await sm.post(`/admin/stocktakes/${t.id}/submit`, { version: t.version });
    expect(sub.body.status).toBe('PENDING_APPROVAL');
    expect((sub.body as St).lines[0]).toMatchObject({ within_norm: false });
    expect(await bal(shelf, b)).toBe(9710);
  });

  it('hàng cân theo quả chỉ cân gam ⇒ giữ số quả theo sổ (không xóa số quả)', async () => {
    const melon = await sku('Dưa lưới', 'PIECE_BY_WEIGHT');
    await stock(shelf, melon, 6000, 50000, 4);
    let s = await start(sm, shelf, [melon]);
    s = await count(sm, s, s.lines[0] as Line, 5900);
    expect(s.lines[0]).toMatchObject({ counted_g: 5900, counted_units: 4, variance_units: 0 });
    const r = await sm.post(`/admin/stocktakes/${s.id}/count-sku`, {
      version: s.version,
      sku_id: melon,
      counted_g: 5950,
    });
    expect(r.status).toBe(200);
    expect((r.body as St).lines[0]).toMatchObject({ counted_g: 5950, counted_units: 4 });
    const done = await sm.post(`/admin/stocktakes/${s.id}/submit`, { version: r.body.version });
    expect(done.body.status).toBe('COMPLETED');
  });

  it('đếm theo mặt hàng: thiếu trừ dần từ lô nhận sớm nhất; xóa phiếu tạm xóa luôn phiếu hủy tạm', async () => {
    const apple = await sku('Táo');
    const old = await stock(shelf, apple, 2000, 30000);
    const young = await stock(shelf, apple, 3000, 30000);
    let s = await start(sm, shelf, [apple]);
    const r = await sm.post(`/admin/stocktakes/${s.id}/count-sku`, {
      version: s.version,
      sku_id: apple,
      counted_g: 4500,
    });
    expect(r.status).toBe(200);
    s = r.body as St;
    const byBatch = Object.fromEntries(s.lines.map((l) => [l.batch.id, l.counted_g]));
    expect(byBatch).toEqual({ [old]: 1500, [young]: 3000 });
    const sp = await sm.post(`/admin/stocktakes/${s.id}/lines/${(s.lines[0] as Line).id}/spoil`, {
      version: s.version,
      qty_g: 100,
      reason_code: 'ROTTEN',
    });
    const spoilId = (sp.body as St).spoilages[0]?.id;
    const del = await sm.delete(`/admin/stocktakes/${s.id}`);
    expect(del.body).toEqual({ id: s.id, deleted: true });
    expect(await e.db.q(`SELECT 1 FROM core.spoilage_logs WHERE id = $1`, [spoilId])).toHaveLength(0);
    expect(await e.db.q(`SELECT * FROM core.stock_reconcile()`)).toEqual([]);
  });
});
