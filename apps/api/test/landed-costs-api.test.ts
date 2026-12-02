import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allocateCost, largestRemainder } from '../src/purchasing/allocation';
import { type AdminEnv, type Client, startAdminEnv } from './helpers/admin-env';
import { schemaErrors } from './helpers/contract';

// CP05 lát 3 — giá nhập & chi phí nhập (§5.4, §21.3.5) trên PostgreSQL THẬT. Cổng: tổng phân bổ = đúng tổng chi phí (phần
// dư nhất quán); sửa giá lô đã xuất ⇒ Master + xác thực lại + nhật ký.
type Line = { id: string; batch: { id: string; code: string; status: string } | null } & Record<string, unknown>;
type Body = { id: string; version: number; status: string; lines: Line[]; costs: Record<string, unknown>[] } & Record<
  string,
  unknown
>;
type BatchBody = { id: string; version: number; status: string } & Record<string, unknown>;

describe('Giá nhập + chi phí nhập (CP05 lát 3)', () => {
  let e: AdminEnv;
  let supplierId: string;
  let whLoc: string;
  let grape: string;
  const err = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];

  beforeAll(async () => {
    e = await startAdminEnv();
    const q = e.db.q;
    supplierId = randomUUID();
    await q(`INSERT INTO core.suppliers (id, code, name, type) VALUES ($1, $2, 'Vườn', 'FARM')`, [
      supplierId,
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
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type, shelf_life_days) VALUES ($1, $2, $3, 'Nho', 'WEIGHT', 10)`,
      [grape, prod, `G-${e.hex()}`],
    );
  }, 300_000);
  afterAll(async () => {
    await e?.close();
  });

  const line = (gross: number, extra: Record<string, unknown> = {}) => ({
    sku_id: grape,
    containers: 1,
    container_tare_g: 0,
    gross_g: gross,
    ...extra,
  });
  const receipt = async (lines: Record<string, unknown>[], c: Client = e.master) => {
    const r = await c.post('/admin/receipts', { supplier_id: supplierId, location_id: whLoc, lines });
    expect(r.status).toBe(201);
    return r.body as Body;
  };
  const addCost = (r: Body, body: Record<string, unknown>, c: Client = e.master) =>
    c.post(`/admin/receipts/${r.id}/costs`, { version: r.version, entry_id: randomUUID(), ...body });
  const complete = (r: Body, body: Record<string, unknown> = {}) =>
    e.master.post(`/admin/receipts/${r.id}/complete`, { version: r.version, ...body });
  const batchRow = async (id: string) =>
    (
      await e.db.q(
        `SELECT invoice_amount::int AS invoice, landed_extra_amount::int AS landed, status FROM core.inventory_batches WHERE id = $1`,
        [id],
      )
    )[0];
  const moves = (id: string) =>
    e.db.q(
      `SELECT movement_type AS t, cost_amount::int AS cost, source_type AS src FROM core.stock_movements WHERE batch_id = $1 ORDER BY created_at`,
      [id],
    );

  it('phần dư lớn nhất: tổng luôn đúng, phần lẻ chia nhất quán theo id lô', () => {
    const m = largestRemainder(100n, [
      { key: 'c', w: 1n },
      { key: 'a', w: 1n },
      { key: 'b', w: 1n },
    ]);
    expect([m.get('a'), m.get('b'), m.get('c')]).toEqual([34n, 33n, 33n]);
    for (let i = 0; i < 200; i++) {
      const total = BigInt(Math.floor(Math.random() * 10_000_000));
      const w = Array.from({ length: 1 + (i % 9) }, (_, k) => ({
        key: `k${k}`,
        w: BigInt(Math.floor(Math.random() * 50_000)) + 1n,
      }));
      expect([...largestRemainder(total, w).values()].reduce((s, x) => s + x, 0n)).toBe(total);
    }
    const t = [
      { batchId: 'b1', lineId: 'l1', grams: 0, containers: 0, value: null },
      { batchId: 'b2', lineId: 'l2', grams: 0, containers: 0, value: 5n },
    ];
    expect(() => allocateCost(10n, 'VALUE', t)).toThrow(/chưa có giá/);
    expect(() => allocateCost(10n, 'NET_WEIGHT', t)).toThrow(/tổng bằng 0/);
    expect(() => allocateCost(10n, 'MANUAL', t, [{ line_id: 'l1', amount: 9 }])).toThrow(/đúng bằng/);
  });

  it('chi phí ghi trên phiếu tạm ⇒ hoàn thành phân bổ theo khối lượng tịnh; tổng phân bổ = đúng tổng; giá vốn nhập = tiền hàng + chi phí', async () => {
    let r = await receipt([
      line(14620, { invoice_price_per_kg: 50000 }),
      line(4900, { invoice_price_per_kg: 50000 }),
      line(1, { invoice_price_per_kg: 50000 }),
    ]);
    const a = await addCost(r, { type_code: 'XE_LANH', amount: 500000 });
    expect(a.status).toBe(200);
    r = a.body as Body;
    expect(schemaErrors('Receipt', r)).toEqual([]);
    expect(r.costs).toMatchObject([
      { type_code: 'XE_LANH', amount: 500000, method: 'NET_WEIGHT', payer: 'OTHER', allocated_at: null },
    ]);
    const d = await complete(r);
    expect(d.status).toBe(200);
    const [b1, b2, b3] = (d.body as Body).lines.map((l) => l.batch?.id as string);
    const alloc = await e.db.q(
      `SELECT batch_id, amount::int AS a FROM core.landed_cost_allocations WHERE entry_id = $1`,
      [r.costs[0]?.['id']],
    );
    const by = new Map(alloc.map((x) => [x['batch_id'], x['a'] as number]));
    // 500.000 × 14.620 / 19.521 = 374.468,5…; × 4.900 = 125.505,8…; × 1 = 25,6… ⇒ phần dư lớn nhất
    expect([by.get(b1), by.get(b2), by.get(b3)]).toEqual([374468, 125506, 26]);
    expect([...by.values()].reduce((s, x) => s + x, 0)).toBe(500000);
    expect(await batchRow(b1 as string)).toEqual({ invoice: 731000, landed: 374468, status: 'ACTIVE' });
    expect(await moves(b1 as string)).toEqual([{ t: 'PURCHASE_IN', cost: 731000 + 374468, src: 'goods_receipt' }]);
    expect(((d.body as Body).costs[0] as { allocated_at: string | null }).allocated_at).not.toBeNull();
    // đã phân bổ ⇒ không xóa được
    const del = await e.master.delete(
      `/admin/receipts/${r.id}/costs/${r.costs[0]?.['id']}?version=${(d.body as Body).version}`,
    );
    expect(err(del)).toEqual([409, 'INVALID_STATE_TRANSITION']);
  });

  it('theo giá trị khi có lô chờ giá ⇒ từ chối; chỉ định tay phải đủ số tiền; xóa chi phí của phiếu tạm', async () => {
    let r = await receipt([line(10000, { invoice_price_per_kg: 40000 }), line(5000)]);
    // theo giá trị khi có dòng chưa giá ⇒ từ chối ngay lúc thêm
    expect(err(await addCost(r, { type_code: 'KIEM_DICH', amount: 90000, method: 'VALUE' }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    // số tiền theo dòng chỉ dùng với chỉ định tay
    expect(
      err(
        await addCost(r, {
          type_code: 'KIEM_DICH',
          amount: 90000,
          manual_shares: [{ line_id: r.lines[0]?.id, amount: 1 }],
        }),
      ),
    ).toEqual([400, 'INVALID_REQUEST']);
    r = (await addCost(r, { type_code: 'KIEM_DICH', amount: 90000, method: 'EQUAL' })).body as Body;
    const entry = r.costs[0]?.['id'] as string;
    const rm = await e.master.delete(`/admin/receipts/${r.id}/costs/${entry}?version=${r.version}`);
    expect(rm.status).toBe(200);
    r = rm.body as Body;
    expect(r.costs).toEqual([]);
    r = (await addCost(r, { type_code: 'KHAC', amount: 1000, method: 'MANUAL' })).body as Body;
    const mid = r.costs[0]?.['id'] as string;
    expect(err(await complete(r))).toEqual([400, 'INVALID_REQUEST']);
    const [l1, l2] = r.lines.map((l) => l.id);
    const bad = await complete(r, { manual_allocations: [{ entry_id: mid, shares: [{ line_id: l1, amount: 999 }] }] });
    expect(err(bad)).toEqual([400, 'INVALID_REQUEST']);
    const ok = await complete(r, {
      manual_allocations: [
        {
          entry_id: mid,
          shares: [
            { line_id: l1, amount: 700 },
            { line_id: l2, amount: 300 },
          ],
        },
      ],
    });
    expect(ok.status).toBe(200);
    const [b1, b2] = (ok.body as Body).lines.map((l) => l.batch?.id as string);
    expect(await batchRow(b1 as string)).toMatchObject({ invoice: 400000, landed: 700 });
    // lô chờ giá: giá vốn nhập NULL, chi phí vẫn cộng vào lô
    expect(await batchRow(b2 as string)).toEqual({ invoice: null, landed: 300, status: 'PENDING_COST' });
    expect(await moves(b2 as string)).toEqual([{ t: 'PURCHASE_IN', cost: null, src: 'goods_receipt' }]);
  });

  it('chi phí đến muộn: phân bổ ngay, COST_ADJUST cho lô có giá, lô chờ giá chỉ cộng chi phí; phiếu có chi phí muộn hủy được (đảo cả chi phí muộn)', async () => {
    const r = await receipt([line(6000, { invoice_price_per_kg: 30000 }), line(4000)]);
    const d = (await complete(r)).body as Body;
    const [b1, b2] = d.lines.map((l) => l.batch?.id as string);
    const late = await addCost(d, { type_code: 'BOC_XEP', amount: 50000, method: 'NET_WEIGHT', payer: 'SUPPLIER' });
    expect(late.status).toBe(200);
    expect(await batchRow(b1 as string)).toMatchObject({ landed: 30000 });
    expect(await batchRow(b2 as string)).toMatchObject({ landed: 20000, status: 'PENDING_COST' });
    expect(await moves(b1 as string)).toEqual([
      { t: 'PURCHASE_IN', cost: 180000, src: 'goods_receipt' },
      { t: 'COST_ADJUST', cost: 30000, src: 'landed_cost_entry' },
    ]);
    expect(await moves(b2 as string)).toEqual([{ t: 'PURCHASE_IN', cost: null, src: 'goods_receipt' }]);
    // nhập giá lô chờ giá ⇒ ghi một lần cả tiền hàng + chi phí đã phân bổ
    const list = await e.master.get('/admin/batches?status=PENDING_COST&limit=200');
    expect(list.status).toBe(200);
    expect(schemaErrors('BatchList', list.body)).toEqual([]);
    const pend = (list.body as { items: BatchBody[] }).items.find((x) => x.id === b2) as BatchBody;
    expect(pend).toBeDefined();
    const set = await e.master.post(`/admin/batches/${b2}/cost`, { version: pend.version, price_per_kg: 25000 });
    expect(set.status).toBe(200);
    expect(schemaErrors('Batch', set.body)).toEqual([]);
    expect(await batchRow(b2 as string)).toEqual({ invoice: 100000, landed: 20000, status: 'ACTIVE' });
    expect((await moves(b2 as string)).at(-1)).toEqual({ t: 'COST_ADJUST', cost: 120000, src: 'batch_cost' });
    // chưa xuất tiếp ⇒ hủy được: đảo nhập kho + chi phí đến muộn + nhập giá — giá trị sổ của cả hai lô về 0
    const c = await e.master.post(`/admin/receipts/${d.id}/cancel`, {
      version: (late.body as Body).version,
      reason: 'Nhập nhầm',
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    for (const b of [b1, b2])
      expect(
        (
          await e.db.q(
            `SELECT COALESCE(sum(cost_amount), 0)::int AS v, COALESCE(sum(qty_g), 0)::int AS g FROM core.stock_movements WHERE batch_id = $1`,
            [b],
          )
        )[0],
      ).toEqual({ v: 0, g: 0 });
  });

  it('sửa giá lô đã xuất ⇒ Master + xác thực lại + lý do + nhật ký; lô chưa xuất sửa được không cần xác thực lại', async () => {
    const r = await receipt([line(10000, { invoice_price_per_kg: 40000 })]);
    const d = (await complete(r)).body as Body;
    const b = d.lines[0]?.batch?.id as string;
    const v = async () =>
      (await e.db.q(`SELECT version FROM core.inventory_batches WHERE id = $1`, [b]))[0]?.['version'] as number;
    // chưa xuất: cần lý do, không cần xác thực lại
    expect(
      err(await e.master.post(`/admin/batches/${b}/cost`, { version: await v(), invoice_amount: 410000 })),
    ).toEqual([400, 'INVALID_REQUEST']);
    const c1 = await e.master.post(`/admin/batches/${b}/cost`, {
      version: await v(),
      invoice_amount: 410000,
      reason: 'Hóa đơn ghi lại',
    });
    expect(c1.status).toBe(200);
    // đã xuất (bán sỉ 1 kg)
    await e.db.q(
      `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, cost_amount,
         source_type, source_id, created_by)
       VALUES ($1, current_date, $2, $3, $4, 'SALE_WHOLESALE', -1000, -41000, 'wholesale_order', $5, $6)`,
      [randomUUID(), whLoc, b, grape, randomUUID(), e.masterId],
    );
    const noStep = await e.master.post(`/admin/batches/${b}/cost`, {
      version: await v(),
      invoice_amount: 420000,
      reason: 'Sửa giá',
    });
    expect(err(noStep)).toEqual([403, 'STEP_UP_REQUIRED']);
    const stepped = await e.masterStepUp();
    const ok = await stepped.post(`/admin/batches/${b}/cost`, {
      version: await v(),
      invoice_amount: 420000,
      reason: 'Nhà cung cấp tính lại',
    });
    expect(ok.status).toBe(200);
    // tách phần chênh: 9 kg còn tồn chỉnh vào tồn kho, 1 kg đã bán vào giá vốn ngày ghi nhận
    expect((await moves(b)).slice(-2)).toEqual([
      { t: 'COST_ADJUST', cost: 9000, src: 'batch_cost' },
      { t: 'COST_EXPENSE', cost: 1000, src: 'batch_cost' },
    ]);
    const audit = await e.db.q(
      `SELECT action, reason, after FROM audit.logs WHERE resource_id = $1 AND action LIKE 'batch.%' ORDER BY at, id`,
      [b],
    );
    expect(audit.map((x) => x['action'])).toEqual(['batch.cost_correct', 'batch.cost_correct']);
    expect(audit[1]).toMatchObject({
      reason: 'Nhà cung cấp tính lại',
      after: { sold_before_change: true, cost_adjust: '10000' },
    });
    // giá không đổi ⇒ từ chối
    expect(
      err(await stepped.post(`/admin/batches/${b}/cost`, { version: await v(), invoice_amount: 420000, reason: 'x' })),
    ).toEqual([400, 'INVALID_REQUEST']);
  });

  it('quyền: người không có quyền giá không thêm chi phí, không thấy chi phí / giá lô; lô của phiếu đã hủy không nhập giá', async () => {
    const sm = await e.storeManager({ grants: ['receipt:create'] });
    const loc = randomUUID();
    await e.db.q(
      `INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`,
      [loc, sm.storeId],
    );
    const r = (await sm.post('/admin/receipts', { supplier_id: supplierId, location_id: loc, lines: [line(3000)] }))
      .body as Body;
    expect(err(await addCost(r, { type_code: 'XE_LANH', amount: 1000 }, sm))).toEqual([403, 'ACTION_FORBIDDEN']);
    const withCost = (await addCost(r, { type_code: 'XE_LANH', amount: 1000 })).body as Body;
    const view = (await sm.get(`/admin/receipts/${r.id}`)).body as Body;
    expect(view.costs).toEqual([]);
    expect(withCost.costs).toHaveLength(1);
    const d = (await sm.post(`/admin/receipts/${r.id}/complete`, { version: withCost.version })).body as Body;
    const list = (await sm.get(`/admin/batches?receipt_id=${r.id}`)).body as { items: Record<string, unknown>[] };
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).not.toHaveProperty('invoice_amount');
    expect(err(await sm.get('/admin/landed-cost-types'))).toEqual([403, 'ACTION_FORBIDDEN']);
    expect((await e.master.get('/admin/landed-cost-types')).body).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ code: 'XE_LANH', name: 'Cước xe lạnh' })]),
    });
    // hủy phiếu ⇒ lô hết hàng, không nhập giá được
    const c = await e.master.post(`/admin/receipts/${r.id}/cancel`, { version: d.version, reason: 'Nhập nhầm' });
    expect(c.status).toBe(200);
    const b = d.lines[0]?.batch?.id as string;
    const [bv] = await e.db.q(`SELECT version FROM core.inventory_batches WHERE id = $1`, [b]);
    const set = await e.master.post(`/admin/batches/${b}/cost`, { version: bv?.['version'], price_per_kg: 10000 });
    expect(err(set)).toEqual([409, 'INVALID_STATE_TRANSITION']);
  });

  it('gửi lại cùng khoản chi phí đến muộn (bấm hai lần) ⇒ không ghi trùng; cùng mã khác nội dung ⇒ 409', async () => {
    const d = (await complete(await receipt([line(8000, { invoice_price_per_kg: 30000 })]))).body as Body;
    const b = d.lines[0]?.batch?.id as string;
    const entryId = randomUUID();
    const body = { version: d.version, entry_id: entryId, type_code: 'PHI_CHO', amount: 40000 };
    const [x, y] = await Promise.all([
      e.master.post(`/admin/receipts/${d.id}/costs`, body),
      e.master.post(`/admin/receipts/${d.id}/costs`, body),
    ]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect(await batchRow(b)).toMatchObject({ landed: 40000 });
    expect((await moves(b)).filter((m) => m['t'] === 'COST_ADJUST')).toHaveLength(1);
    const other = await e.master.post(`/admin/receipts/${d.id}/costs`, { ...body, amount: 1 });
    expect(err(other)).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
  });

  it('nhập giá lô: quyền cấp riêng theo cửa hàng không sửa lô nơi khác; trả lời không lộ giá khi không có quyền xem giá', async () => {
    const sm = await e.storeManager({ grants: ['batch:cost_write'] });
    const loc = randomUUID();
    await e.db.q(
      `INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`,
      [loc, sm.storeId],
    );
    const own = (
      await complete(
        (await e.master.post('/admin/receipts', { supplier_id: supplierId, location_id: loc, lines: [line(2000)] }))
          .body as Body,
      )
    ).body as Body;
    const far = (await complete(await receipt([line(2000)]))).body as Body;
    const bOwn = own.lines[0]?.batch?.id as string;
    const bFar = far.lines[0]?.batch?.id as string;
    const ver = async (id: string) =>
      (await e.db.q(`SELECT version FROM core.inventory_batches WHERE id = $1`, [id]))[0]?.['version'] as number;
    expect(err(await sm.post(`/admin/batches/${bFar}/cost`, { version: await ver(bFar), price_per_kg: 9000 }))).toEqual(
      [404, 'RESOURCE_NOT_FOUND'],
    );
    // không dò được giá / trạng thái lô ngoài phạm vi: đúng giá hiện có hay sai phiên bản đều chỉ 404
    expect(
      (await e.master.post(`/admin/batches/${bFar}/cost`, { version: await ver(bFar), price_per_kg: 7000 })).status,
    ).toBe(200);
    for (const probe of [
      { version: await ver(bFar), price_per_kg: 7000 }, // đúng giá hiện có ⇒ (trong phạm vi sẽ là "giá không đổi")
      { version: (await ver(bFar)) + 9, price_per_kg: 1 }, // sai phiên bản
    ])
      expect(err(await sm.post(`/admin/batches/${bFar}/cost`, probe))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    const ok = await sm.post(`/admin/batches/${bOwn}/cost`, { version: await ver(bOwn), price_per_kg: 9000 });
    expect(ok.status).toBe(200);
    expect(ok.body).not.toHaveProperty('invoice_amount');
    expect(ok.body).not.toHaveProperty('landed_extra_amount');
  });

  it('nhập giá lô rồi hủy phiếu (chưa bán) ⇒ hủy được, đảo cả điều chỉnh giá vốn; chia theo số thùng', async () => {
    let r = await receipt([line(3000, { containers: 3 }), line(3000, { containers: 1 })]);
    r = (await addCost(r, { type_code: 'BOC_XEP', amount: 4000, method: 'CONTAINERS' })).body as Body;
    const d = (await complete(r)).body as Body;
    const [b1, b2] = d.lines.map((l) => l.batch?.id as string);
    expect([(await batchRow(b1 as string))?.['landed'], (await batchRow(b2 as string))?.['landed']]).toEqual([
      3000, 1000,
    ]);
    const [bv] = await e.db.q(`SELECT version FROM core.inventory_batches WHERE id = $1`, [b1]);
    expect(
      (await e.master.post(`/admin/batches/${b1}/cost`, { version: bv?.['version'], price_per_kg: 20000 })).status,
    ).toBe(200);
    const c = await e.master.post(`/admin/receipts/${d.id}/cancel`, { version: d.version, reason: 'Nhập nhầm' });
    expect(c.status).toBe(200);
    const [sum] = await e.db.q(
      `SELECT COALESCE(sum(cost_amount), 0)::int AS s FROM core.stock_movements WHERE batch_id = $1`,
      [b1],
    );
    expect(sum).toEqual({ s: 0 });
  });

  it('sửa giá lô đã bán: người không phải Master (có quyền sửa giá lô theo cửa hàng) ⇒ 403 kể cả khi trong phạm vi', async () => {
    const sm = await e.storeManager({ grants: ['batch:cost_write'] });
    const loc = randomUUID();
    await e.db.q(
      `INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`,
      [loc, sm.storeId],
    );
    const r = (
      await e.master.post('/admin/receipts', {
        supplier_id: supplierId,
        location_id: loc,
        lines: [line(4000, { invoice_price_per_kg: 30000 })],
      })
    ).body as Body;
    const d = (await complete(r)).body as Body;
    const b = d.lines[0]?.batch?.id as string;
    await e.db.q(
      `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, cost_amount,
         source_type, source_id, created_by)
       VALUES ($1, current_date, $2, $3, $4, 'SALE_POS', -500, -15000, 'sale', $5, $6)`,
      [randomUUID(), loc, b, grape, randomUUID(), e.masterId],
    );
    const [v] = await e.db.q(`SELECT version FROM core.inventory_batches WHERE id = $1`, [b]);
    const x = await sm.post(`/admin/batches/${b}/cost`, {
      version: v?.['version'],
      invoice_amount: 130000,
      reason: 'Sửa giá',
    });
    expect(err(x)).toEqual([403, 'ACTION_FORBIDDEN']);
  });
});
