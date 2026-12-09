import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schemaErrors } from './helpers/contract';
import { type AdminEnv, startAdminEnv } from './helpers/admin-env';

// CP16 lát 4 — soạn, cân, soạn xong (T14), xuất (trừ kho theo lô), giao xong (phát sinh công nợ DB tự ghi), giao thất bại
// (đảo phát sinh), khách tự lấy. Đối soát kho + công nợ rỗng sau cả chuỗi. PostgreSQL + Redis thật.

type Line = {
  id: string;
  actual_g: number | null;
  amount: number | null;
  picks: { batch_id: string; qty_g: number }[];
};
type Sheet = {
  id: string;
  status: string;
  version: number;
  actual_subtotal: number | null;
  actual_total: number | null;
  paid_amount: number;
  due_date: string | null;
  delivery_method: string | null;
  lines: Line[];
  suggestions?: {
    line_id: string;
    enough: boolean;
    batches: { batch_id: string; qty_g: number; qty_units: number }[];
  }[];
};

describe('Soạn + giao đơn sỉ (CP16 lát 4)', () => {
  let e: AdminEnv;
  let loc: string;
  let grape: string;
  let melon: string;
  let early: string; // nho 3 kg, hạn gần
  let late: string; // nho 10 kg, hạn xa
  let melonBatch: string;
  let list: string;
  const err = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const day = (d: number) => new Date(Date.now() + 7 * 3_600_000 + d * 86_400_000).toISOString().slice(0, 10);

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
    loc = randomUUID();
    await q(
      `INSERT INTO core.locations (id, warehouse_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`,
      [loc, wh],
    );
    const cat = randomUUID();
    await q(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${e.hex()}`]);
    const prod = randomUUID();
    await q(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, 'Nho')`, [prod, cat]);
    const sku = async (type: string) => {
      const id = randomUUID();
      await q(`INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type) VALUES ($1, $2, $3, $4, $5)`, [
        id,
        prod,
        `W-${e.hex()}`,
        `Hàng ${type}`,
        type,
      ]);
      return id;
    };
    grape = await sku('WEIGHT');
    melon = await sku('PIECE_FIXED');
    const receive = async (line: Record<string, unknown>) => {
      const r = await e.master.post('/admin/receipts', { supplier_id: supplier, location_id: loc, lines: [line] });
      if (r.status !== 201) throw new Error(JSON.stringify(r.body));
      const d = await e.master.post(`/admin/receipts/${r.body.id as string}/complete`, { version: r.body.version });
      expect(d.status).toBe(200);
      return (d.body as { lines: { batch: { id: string } }[] }).lines[0]?.batch.id as string;
    };
    early = await receive({
      sku_id: grape,
      containers: 0,
      gross_g: 3000,
      invoice_price_per_kg: 30000,
      expiry_date: day(3),
    });
    late = await receive({
      sku_id: grape,
      containers: 0,
      gross_g: 10000,
      invoice_price_per_kg: 30000,
      expiry_date: day(9),
    });
    melonBatch = await receive({ sku_id: melon, units: 10 }); // chờ giá ⇒ giá vốn xuất để trống
    const pl = await e.master.post('/admin/wholesale-price-lists', {
      name: 'Nhà hàng',
      valid_from: '2026-01-01',
      items: [
        { sku_id: grape, price_per_kg: 45000 },
        { sku_id: melon, price_per_unit: 20000 },
      ],
    });
    list = pl.body.id as string;
  }, 300_000);
  afterAll(async () => {
    await e?.close();
  });

  const customer = async (extra: Record<string, unknown> = {}) =>
    (
      await e.master.post('/admin/wholesale-customers', {
        name: `Khách ${e.hex()}`,
        price_list_id: list,
        payment_terms_days: 7,
        ...extra,
      })
    ).body.id as string;
  const confirmed = async (c: string, lines: unknown[], extra: Record<string, unknown> = {}) => {
    const o = await e.master.post('/admin/wholesale-orders', { customer_id: c, location_id: loc, lines, ...extra });
    expect(o.status).toBe(201);
    const cf = await e.master.post(`/admin/wholesale-orders/${o.body.id as string}/confirm`, { version: 0 });
    expect(cf.status).toBe(200);
    return cf.body as Sheet;
  };
  const post = async (o: Sheet, step: string, body: Record<string, unknown> = {}) => {
    const r = await e.master.post(`/admin/wholesale-orders/${o.id}/${step}`, { version: o.version, ...body });
    if (r.status !== 200) throw new Error(`${step}: ${r.status} ${JSON.stringify(r.body)}`);
    expect(schemaErrors('WholesaleOrder', r.body)).toEqual([]);
    return r.body as Sheet;
  };
  const weigh = async (o: Sheet, lineId: string, picks: unknown[]) => {
    const r = await e.master.put(`/admin/wholesale-orders/${o.id}/lines/${lineId}/picks`, {
      version: o.version,
      picks,
    });
    if (r.status !== 200) throw new Error(`weigh: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as Sheet;
  };
  const bal = async (batch: string) =>
    Number(
      (
        await e.db.q(
          `SELECT on_hand_g::int + on_hand_units AS v FROM core.stock_balances WHERE location_id = $1 AND batch_id = $2`,
          [loc, batch],
        )
      )[0]?.['v'] ?? 0,
    );
  const reconciled = async () => {
    expect(await e.db.q(`SELECT * FROM core.stock_reconcile()`)).toEqual([]);
    expect(await e.db.q(`SELECT * FROM core.receivable_reconcile()`)).toEqual([]);
  };

  it('chuỗi đầy đủ: gợi ý lô theo hạn dùng → cân thực khác số đặt → soạn xong (T14) → xuất trừ kho → giao xong ghi công nợ', async () => {
    const c = await customer();
    let o = await confirmed(
      c,
      [
        { sku_id: grape, ordered_g: 5000 },
        { sku_id: melon, ordered_units: 4 },
      ],
      { discount_bps: 500, shipping_fee: 30000 },
    );
    const [lg, lm] = o.lines as [Line, Line];
    // phiếu soạn: lô hạn gần trước
    const sh = await e.master.get(`/admin/wholesale-orders/${o.id}/pick-sheet`);
    if (sh.status !== 200) throw new Error(JSON.stringify(sh.body));
    expect(schemaErrors('WholesaleOrder', sh.body)).toEqual([]);
    expect((sh.body as Sheet).suggestions?.find((s) => s.line_id === lg.id)?.batches).toEqual([
      expect.objectContaining({ batch_id: early, qty_g: 3000 }),
      expect.objectContaining({ batch_id: late, qty_g: 2000 }),
    ]);
    // chưa bắt đầu soạn ⇒ không cân được
    expect(
      err(
        await e.master.put(`/admin/wholesale-orders/${o.id}/lines/${lg.id}/picks`, { version: o.version, picks: [] }),
      ),
    ).toEqual([409, 'INVALID_STATE_TRANSITION']);
    o = await post(o, 'start-picking');
    expect(o.status).toBe('PICKING');
    // cân thực 5.123 g (3.000 lô gần + 2.123 lô xa), dưa 4 quả
    o = await weigh(o, lg.id, [
      { batch_id: early, qty_g: 3000 },
      { batch_id: late, qty_g: 2123 },
    ]);
    // soạn xong khi còn dòng chưa cân ⇒ 400
    expect(err(await e.master.post(`/admin/wholesale-orders/${o.id}/ready`, { version: o.version }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    o = await weigh(o, lm.id, [{ batch_id: melonBatch, qty_units: 4 }]);
    // 5.123 g × 45.000 / 1000 = 230.535; dưa 80.000 ⇒ 310.535; −5% (15.527) + 30.000 = 325.008
    expect(o.lines.map((l) => l.amount)).toEqual([230535, 80000]);
    o = await post(o, 'ready');
    expect(o).toMatchObject({ status: 'READY', actual_subtotal: 310535, actual_total: 325008 });
    expect(await bal(early)).toBe(3000); // chưa trừ kho

    o = await post(o, 'dispatch', { delivery_method: 'INTERNAL_SHIPPER' });
    expect(o).toMatchObject({ status: 'DELIVERING', delivery_method: 'INTERNAL_SHIPPER' });
    expect([await bal(early), await bal(late), await bal(melonBatch)]).toEqual([0, 10000 - 2123, 6]);
    const mv = await e.db.q(
      `SELECT movement_type::text AS t, qty_g::int AS g, qty_units AS u, cost_amount::int AS c FROM core.stock_movements
        WHERE source_type = 'wholesale_order' AND source_id = $1 ORDER BY qty_g`,
      [o.id],
    );
    expect(mv).toEqual(
      expect.arrayContaining([
        { t: 'SALE_WHOLESALE', g: -3000, u: 0, c: -90000 },
        { t: 'SALE_WHOLESALE', g: -2123, u: 0, c: -63690 },
        { t: 'SALE_WHOLESALE', g: 0, u: -4, c: null },
      ]),
    );
    o = await post(o, 'deliver');
    expect(o).toMatchObject({ status: 'DELIVERED', due_date: day(7) });
    const [inv] = await e.db.q(
      `SELECT amount::int AS a FROM core.wholesale_receivables WHERE order_id = $1 AND entry_type = 'INVOICE'`,
      [o.id],
    );
    expect(inv?.['a']).toBe(325008);
    const cust = await e.master.get(`/admin/wholesale-customers/${c}`);
    expect(cust.body).toMatchObject({ balance_amount: 325008 });
    await reconciled();
  });

  it('giao thất bại: đảo phát sinh (hàng về kho), xuất lại trừ lần nữa; khách tự lấy giao xong ngay; cọc trả trước', async () => {
    const c = await customer();
    let o = await confirmed(c, [{ sku_id: grape, ordered_g: 1000 }]);
    o = await post(o, 'start-picking');
    o = await weigh(o, (o.lines[0] as Line).id, [{ batch_id: late, qty_g: 1000 }]);
    o = await post(o, 'ready');
    const before = await bal(late);
    // giao ngay khi chưa xuất mà không phải khách tự lấy ⇒ 409
    expect(err(await e.master.post(`/admin/wholesale-orders/${o.id}/deliver`, { version: o.version }))).toEqual([
      409,
      'INVALID_STATE_TRANSITION',
    ]);
    expect(
      err(
        await e.master.post(`/admin/wholesale-orders/${o.id}/dispatch`, {
          version: o.version,
          delivery_method: 'OTHER',
        }),
      ),
    ).toEqual([400, 'INVALID_REQUEST']);
    o = await post(o, 'dispatch', { delivery_method: 'OTHER', delivery_party: 'Xe ông Tư' });
    expect(await bal(late)).toBe(before - 1000);
    expect(
      (await e.master.post(`/admin/wholesale-orders/${o.id}/delivery-failed`, { version: o.version, reason: 'x' }))
        .status,
    ).toBe(400);
    o = await post(o, 'delivery-failed', { reason: 'Khách đóng cửa' });
    expect(o.status).toBe('READY');
    expect(await bal(late)).toBe(before);
    const logs = await e.db.q(`SELECT action, after FROM audit.logs WHERE resource_id = $1 ORDER BY at, id`, [o.id]);
    expect(logs.find((l) => l['action'] === 'wholesale_order.delivery_failed')?.['after']).toMatchObject({
      reason: 'Khách đóng cửa',
      reversed_movements: 1,
    });
    o = await post(o, 'dispatch', { delivery_method: 'INTERNAL_SHIPPER' });
    expect(await bal(late)).toBe(before - 1000);
    o = await post(o, 'deliver');
    expect(o.status).toBe('DELIVERED');

    // khách tự lấy + cọc trước: cọc 100.000 cho đơn 45.000 ⇒ giao xong là "đã trả"
    let p = await confirmed(c, [{ sku_id: grape, ordered_g: 1000 }]);
    await e.db.q(
      `INSERT INTO core.wholesale_receivables (id, customer_id, entry_type, amount, method, order_id, occurred_on, created_by)
       VALUES ($1, $2, 'PAYMENT', -100000, 'CASH', $3, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $4)`,
      [randomUUID(), c, p.id, e.masterId],
    );
    p = (await e.master.get(`/admin/wholesale-orders/${p.id}`)).body as Sheet;
    p = await post(p, 'start-picking');
    p = await weigh(p, (p.lines[0] as Line).id, [{ batch_id: late, qty_g: 1000 }]);
    p = await post(p, 'ready');
    p = await post(p, 'deliver', { self_pickup: true });
    expect(p).toMatchObject({ status: 'PAID', delivery_method: 'SELF_PICKUP', paid_amount: 45000 });
    expect(await bal(late)).toBe(before - 2000);
    await reconciled();
  });

  it('kiểm cân: lô khác mặt hàng / hết hạn / vượt tồn; dòng không có hàng; hủy khi đã soạn; phạm vi; hàng đợi', async () => {
    const c = await customer();
    let o = await confirmed(c, [
      { sku_id: grape, ordered_g: 2000 },
      { sku_id: melon, ordered_units: 2 },
    ]);
    o = await post(o, 'start-picking');
    const [lg, lm] = o.lines as [Line, Line];
    const put = (lineId: string, picks: unknown[]) =>
      e.master.put(`/admin/wholesale-orders/${o.id}/lines/${lineId}/picks`, { version: o.version, picks });
    expect(err(await put(lg.id, [{ batch_id: melonBatch, qty_units: 1 }]))).toEqual([400, 'INVALID_REQUEST']);
    expect(err(await put(lg.id, [{ batch_id: late, qty_units: 3 }]))).toEqual([400, 'INVALID_REQUEST']);
    expect(err(await put(lm.id, [{ batch_id: melonBatch, qty_g: 100, qty_units: 1 }]))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    expect(err(await put(lg.id, [{ batch_id: late, qty_g: 99_000 }]))).toEqual([422, 'STOCK_INSUFFICIENT']);
    expect(
      err(
        await put(lg.id, [
          { batch_id: late, qty_g: 100 },
          { batch_id: late, qty_g: 100 },
        ]),
      ),
    ).toEqual([400, 'INVALID_REQUEST']);
    // dòng dưa không có hàng ⇒ thành tiền 0
    o = await weigh(o, lm.id, []);
    expect(o.lines.find((l) => l.id === lm.id)).toMatchObject({ actual_g: 0, amount: 0 });
    o = await weigh(o, lg.id, [{ batch_id: late, qty_g: 1800 }]);
    o = await weigh(o, lg.id, [{ batch_id: late, qty_g: 1950 }]); // cân lại thay lô cũ
    expect(o.lines.find((l) => l.id === lg.id)?.picks).toEqual([
      expect.objectContaining({ batch_id: late, qty_g: 1950 }),
    ]);
    expect(err(await e.master.post(`/admin/wholesale-orders/${o.id}/ready`, { version: o.version - 1 }))).toEqual([
      409,
      'VERSION_CONFLICT',
    ]);
    o = await post(o, 'ready');
    expect(o).toMatchObject({ actual_total: 87750 }); // 1.950 g × 45.000

    // phạm vi: cửa hàng trưởng có quyền soạn ở cửa hàng mình không thấy đơn của kho tổng
    const sm = await e.storeManager({ grants: ['wholesale:fulfill'] });
    expect(err(await sm.get(`/admin/wholesale-orders/${o.id}/pick-sheet`))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    expect((await sm.get('/admin/wholesale-picking')).body.items).toEqual([]);
    const qu = await e.master.get(`/admin/wholesale-picking?location_id=${loc}&status=READY`);
    expect(schemaErrors('WholesalePickingQueue', qu.body)).toEqual([]);
    expect(qu.body.items).toContainEqual(expect.objectContaining({ id: o.id, status: 'READY', line_count: 2 }));

    // hủy khi đã soạn xong (chưa xuất) ⇒ không đụng kho
    const before = await bal(late);
    const cx = await e.master.post(`/admin/wholesale-orders/${o.id}/cancel`, {
      version: o.version,
      reason: 'Khách đổi ý',
    });
    expect(cx.status).toBe(200);
    expect(await bal(late)).toBe(before);

    // lô hết hạn dùng (ngày giao sau hạn) không cân được
    let x = await confirmed(c, [{ sku_id: grape, ordered_g: 500 }], { delivery_date: day(5) });
    x = await post(x, 'start-picking');
    expect(
      err(
        await e.master.put(`/admin/wholesale-orders/${x.id}/lines/${(x.lines[0] as Line).id}/picks`, {
          version: x.version,
          picks: [{ batch_id: early, qty_g: 500 }],
        }),
      ),
    ).toEqual([400, 'INVALID_REQUEST']);
    await reconciled();
  });

  it('giữ tồn đã cân cho đơn khác; soạn lại khi lô hỏng / hết hạn trước xuất; đơn không có hàng; phiếu soạn của đơn tạm', async () => {
    const c = await customer();
    // nho lô riêng 1 kg để thử giữ tồn
    const free = await bal(late);
    let a = await confirmed(c, [{ sku_id: grape, ordered_g: 1000 }]);
    let b = await confirmed(c, [{ sku_id: grape, ordered_g: 1000 }]);
    a = await post(a, 'start-picking');
    b = await post(b, 'start-picking');
    a = await weigh(a, (a.lines[0] as Line).id, [{ batch_id: late, qty_g: free - 500 }]);
    // đơn B chỉ còn 500 g chưa ai cân trên lô này
    const over = await e.master.put(`/admin/wholesale-orders/${b.id}/lines/${(b.lines[0] as Line).id}/picks`, {
      version: b.version,
      picks: [{ batch_id: late, qty_g: 600 }],
    });
    expect(err(over)).toEqual([422, 'STOCK_INSUFFICIENT']);
    b = await weigh(b, (b.lines[0] as Line).id, [{ batch_id: late, qty_g: 500 }]);
    // soạn xong rồi soạn lại: tiền thực xóa, cân lại được, soạn xong chốt lại
    a = await post(a, 'ready');
    expect(err(await e.master.post(`/admin/wholesale-orders/${a.id}/repick`, { version: a.version }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    a = await post(a, 'repick', { reason: 'Một phần nho bị dập' });
    expect(a).toMatchObject({ status: 'PICKING', actual_total: null, actual_subtotal: null });
    a = await weigh(a, (a.lines[0] as Line).id, [{ batch_id: late, qty_g: 900 }]);
    a = await post(a, 'ready');
    expect(a.actual_total).toBe(40500);
    const logs = await e.db.q(
      `SELECT after FROM audit.logs WHERE resource_id = $1 AND action = 'wholesale_order.ready' ORDER BY at, id`,
      [a.id],
    );
    expect(logs.at(-1)?.['after']).toMatchObject({ actual_total: 40500 });
    // phiếu soạn / thao tác soạn: đơn tạm và đơn đã hủy không thấy (thông tin người nhận chỉ trong khâu soạn → giao)
    const d = await e.master.post('/admin/wholesale-orders', {
      customer_id: c,
      location_id: loc,
      lines: [{ sku_id: grape, ordered_g: 100 }],
    });
    expect(err(await e.master.get(`/admin/wholesale-orders/${d.body.id as string}/pick-sheet`))).toEqual([
      404,
      'RESOURCE_NOT_FOUND',
    ]);
    // đơn không cân được gì ⇒ không soạn xong (hủy thay vì giao đơn rỗng)
    b = await weigh(b, (b.lines[0] as Line).id, []);
    expect(err(await e.master.post(`/admin/wholesale-orders/${b.id}/ready`, { version: b.version }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    await e.master.post(`/admin/wholesale-orders/${b.id}/cancel`, { version: b.version, reason: 'Hết hàng' });
    // lô ngừng bán sau khi soạn xong ⇒ xuất bị chặn, soạn lại đổi lô rồi xuất được
    const before = await bal(late);
    await e.db.q(
      `UPDATE core.inventory_batches SET stop_sell_app_date = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date WHERE id = $1`,
      [late],
    );
    const st = await e.master.post(`/admin/wholesale-orders/${a.id}/dispatch`, {
      version: a.version,
      delivery_method: 'INTERNAL_SHIPPER',
    });
    expect(err(st)).toEqual([409, 'INVALID_STATE_TRANSITION']);
    expect(await bal(late)).toBe(before);
    await e.db.q(`UPDATE core.inventory_batches SET stop_sell_app_date = NULL WHERE id = $1`, [late]);
    a = await post(a, 'repick', { reason: 'Đổi lô' });
    a = await post(a, 'ready');
    a = await post(a, 'dispatch', { delivery_method: 'INTERNAL_SHIPPER' });
    expect(await bal(late)).toBe(before - 900);
    await reconciled();
  });

  it('hàng cân theo quả: lấy hết gam phải ghi đủ số quả, lô về hết hàng', async () => {
    const id = randomUUID();
    const [p] = await e.db.q(`SELECT product_id FROM core.skus WHERE id = $1`, [grape]);
    await e.db.q(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type) VALUES ($1, $2, $3, 'Dứa', 'PIECE_BY_WEIGHT')`,
      [id, p?.['product_id'], `W-${e.hex()}`],
    );
    const supplier = (await e.db.q(`SELECT id FROM core.suppliers LIMIT 1`))[0]?.['id'] as string;
    const r = await e.master.post('/admin/receipts', {
      supplier_id: supplier,
      location_id: loc,
      lines: [{ sku_id: id, containers: 0, gross_g: 2000, units: 2, invoice_price_per_kg: 10000 }],
    });
    const done = await e.master.post(`/admin/receipts/${r.body.id as string}/complete`, { version: r.body.version });
    const pine = (done.body as { lines: { batch: { id: string } }[] }).lines[0]?.batch.id as string;
    const pl = await e.master.post('/admin/wholesale-price-lists', {
      name: `Dứa ${e.hex()}`,
      valid_from: '2026-01-01',
      items: [{ sku_id: id, price_per_kg: 20000 }],
    });
    const c = await customer({ price_list_id: pl.body.id });
    let o = await confirmed(c, [{ sku_id: id, ordered_g: 2000 }]);
    o = await post(o, 'start-picking');
    const line = (o.lines[0] as Line).id;
    const bad = await e.master.put(`/admin/wholesale-orders/${o.id}/lines/${line}/picks`, {
      version: o.version,
      picks: [{ batch_id: pine, qty_g: 2000, qty_units: 1 }],
    });
    expect(err(bad)).toEqual([400, 'INVALID_REQUEST']);
    o = await weigh(o, line, [{ batch_id: pine, qty_g: 2000, qty_units: 2 }]);
    o = await post(o, 'ready');
    o = await post(o, 'dispatch', { delivery_method: 'INTERNAL_SHIPPER' });
    const [b] = await e.db.q(`SELECT status::text AS s FROM core.inventory_batches WHERE id = $1`, [pine]);
    expect(b?.['s']).toBe('DEPLETED');
    await reconciled();
  });
});
