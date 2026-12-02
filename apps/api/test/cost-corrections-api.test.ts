import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AdminEnv, type Client, startAdminEnv } from './helpers/admin-env';
import { schemaErrors } from './helpers/contract';

// CP06 lát 6 — việc chuyển tiếp CP05 §8 trên PostgreSQL THẬT: sửa giá / chi phí đến muộn / đảo chi phí trên lô đã bán tách
// phần chênh (phần còn tồn chỉnh vào từng vị trí, phần đã bán vào giá vốn — COST_EXPENSE); chi phí nhập không hoàn của
// hàng trả vào chi phí. Cổng: sau mọi chuỗi, giá trị sổ của mỗi (vị trí, lô) = giá lô × tồn ÷ lượng nhập.
type Cost = { id: string; amount: number; reversal_of_id: string | null };
type Body = {
  id: string;
  version: number;
  status: string;
  lines: { id: string; batch: { id: string } | null }[];
  costs: Cost[];
};

describe('Sửa giá trị lô đã bán / đảo chi phí nhập (CP06 lát 6)', () => {
  let e: AdminEnv;
  let stepped: Client;
  let supplierId: string;
  let whLoc: string;
  let loc2: string;
  let transit: string;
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
    loc2 = randomUUID();
    await q(
      `INSERT INTO core.locations (id, warehouse_id, type, code, name)
       VALUES ($1, $3, 'STORAGE', 'KHO', 'Kho'), ($2, $3, 'COLD_ROOM', 'LANH', 'Kho lạnh')`,
      [whLoc, loc2, wh],
    );
    transit = (await q(`SELECT id FROM core.locations WHERE warehouse_id = $1 AND type = 'IN_TRANSIT'`, [wh]))[0]?.[
      'id'
    ] as string;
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

  /** phiếu nhập 1 dòng đã hoàn thành ⇒ lô */
  const received = async (g: number, pricePerKg: number, cost?: number) => {
    const r = await e.master.post('/admin/receipts', {
      supplier_id: supplierId,
      location_id: whLoc,
      lines: [{ sku_id: grape, containers: 1, container_tare_g: 0, gross_g: g, invoice_price_per_kg: pricePerKg }],
    });
    expect(r.status).toBe(201);
    let d = r.body as Body;
    if (cost) {
      const c = await e.master.post(`/admin/receipts/${d.id}/costs`, {
        version: d.version,
        entry_id: randomUUID(),
        type_code: 'BOC_XEP',
        amount: cost,
        method: 'NET_WEIGHT',
        payer: 'SUPPLIER',
      });
      expect(c.status).toBe(200);
      d = c.body as Body;
    }
    const done = await e.master.post(`/admin/receipts/${d.id}/complete`, { version: d.version });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const body = done.body as Body;
    return { receipt: body, batch: body.lines[0]?.batch?.id as string };
  };
  /** phát sinh ghi thẳng (bán / chuyển vị trí) — giá vốn theo giá lô lúc ghi */
  const move = (loc: string, batch: string, type: string, g: number, cost: number) =>
    e.db.q(
      `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, cost_amount,
         source_type, source_id, created_by)
       VALUES ($1, current_date, $2, $3, $4, $5, $6, $7, 'test', $8, $9)`,
      [randomUUID(), loc, batch, grape, type, g, cost, randomUUID(), e.masterId],
    );
  const relocate = async (from: string, to: string, batch: string, g: number, cost: number) => {
    await move(from, batch, 'TRANSFER_OUT', -g, -cost);
    await move(to, batch, 'TRANSFER_IN', g, cost);
  };
  const version = async (b: string) =>
    (await e.db.q(`SELECT version FROM core.inventory_batches WHERE id = $1`, [b]))[0]?.['version'] as number;
  const tail = async (b: string, n: number) =>
    (
      await e.db.q(
        `SELECT movement_type AS t, location_id AS loc, cost_amount::int AS cost FROM core.stock_movements
          WHERE batch_id = $1 ORDER BY created_at, id`,
        [b],
      )
    ).slice(-n);
  /** cổng: giá trị sổ mỗi vị trí (trừ COST_EXPENSE) = làm tròn((tiền hàng + chi phí) × tồn ÷ lượng nhập) */
  const valuesExact = async (b: string) => {
    const rows = await e.db.q(
      `WITH v AS (SELECT location_id, sum(cost_amount) AS v FROM core.stock_movements
                   WHERE batch_id = $1 AND movement_type <> 'COST_EXPENSE' GROUP BY location_id)
       SELECT v.location_id, v.v::bigint AS v,
              ((i.invoice_amount + i.landed_extra_amount) * COALESCE(s.on_hand_g, 0) * 2 + i.qty_in_g) / (2 * i.qty_in_g) AS t
         FROM v JOIN core.inventory_batches i ON i.id = $1
         LEFT JOIN core.stock_balances s ON s.batch_id = $1 AND s.location_id = v.location_id`,
      [b],
    );
    for (const r of rows) expect(Number(r['v']), `vị trí ${String(r['location_id'])}`).toBe(Number(r['t']));
  };
  const reverse = (c: Client, r: Body, entry: string, reason = 'Ghi nhầm hóa đơn') =>
    c.post(`/admin/receipts/${r.id}/costs/${entry}/reverse`, { reason });

  it('đảo khoản phân bổ lúc hoàn thành trên lô chưa bán ⇒ không cần xác thực lại, chỉnh trọn vào tồn; hủy phiếu sau đó được', async () => {
    const { receipt, batch } = await received(8000, 25000, 16000); // 200.000 + 16.000
    const entry = receipt.costs[0]?.id as string;
    const rv = await reverse(e.master, receipt, entry);
    expect(rv.status, JSON.stringify(rv.body)).toBe(200);
    expect(await tail(batch, 1)).toEqual([{ t: 'COST_ADJUST', loc: whLoc, cost: -16000 }]);
    await valuesExact(batch);
    const c = await e.master.post(`/admin/receipts/${receipt.id}/cancel`, {
      version: (rv.body as Body).version,
      reason: 'Nhập nhầm',
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(
      (
        await e.db.q(
          `SELECT COALESCE(sum(cost_amount), 0)::int AS v, COALESCE(sum(qty_g), 0)::int AS g FROM core.stock_movements WHERE batch_id = $1`,
          [batch],
        )
      )[0],
    ).toEqual({ v: 0, g: 0 });
  });

  it('chi phí đến muộn trên lô đã bán một nửa ⇒ tách; đảo khoản (Master, xác thực lại) ⇒ trừ đúng lại', async () => {
    const { receipt, batch } = await received(10000, 30000); // 300.000đ
    await move(whLoc, batch, 'SALE_WHOLESALE', -5000, -150000);
    const late = await e.master.post(`/admin/receipts/${receipt.id}/costs`, {
      version: receipt.version,
      entry_id: randomUUID(),
      type_code: 'BOC_XEP',
      amount: 20000,
      method: 'NET_WEIGHT',
      payer: 'SUPPLIER',
    });
    expect(late.status, JSON.stringify(late.body)).toBe(200);
    expect(await tail(batch, 2)).toEqual([
      { t: 'COST_ADJUST', loc: whLoc, cost: 10000 },
      { t: 'COST_EXPENSE', loc: whLoc, cost: 10000 },
    ]);
    await valuesExact(batch);
    const d = late.body as Body;
    const entry = d.costs.find((c) => c.amount === 20000)?.id as string;
    // chỉ Master; lô đã bán ⇒ cần xác thực lại
    const sm = await e.storeManager({ grants: ['purchase_price:write'] });
    expect(err(await reverse(sm, d, entry))).toEqual([403, 'ACTION_FORBIDDEN']);
    expect(err(await reverse(e.master, d, entry))).toEqual([403, 'STEP_UP_REQUIRED']);
    stepped = await e.masterStepUp(); // từ đây phiên Master đã xác thực lại (các ca sau dùng chung)
    const rv = await reverse(stepped, d, entry);
    expect(rv.status, JSON.stringify(rv.body)).toBe(200);
    expect(schemaErrors('Receipt', rv.body)).toEqual([]);
    const costs = (rv.body as Body).costs;
    expect(costs.find((c) => c.reversal_of_id === entry)?.amount).toBe(-20000);
    expect(
      (await e.db.q(`SELECT landed_extra_amount::int AS l FROM core.inventory_batches WHERE id = $1`, [batch]))[0],
    ).toEqual({ l: 0 });
    expect(await tail(batch, 2)).toEqual([
      { t: 'COST_ADJUST', loc: whLoc, cost: -10000 },
      { t: 'COST_EXPENSE', loc: whLoc, cost: -10000 },
    ]);
    await valuesExact(batch);
    // đảo lần hai / đảo khoản đảo ⇒ chặn; khoản không thuộc phiếu ⇒ 404
    expect(err(await reverse(stepped, d, entry))).toEqual([409, 'INVALID_STATE_TRANSITION']);
    const revId = costs.find((c) => c.reversal_of_id === entry)?.id as string;
    expect(err(await reverse(stepped, d, revId))).toEqual([409, 'INVALID_STATE_TRANSITION']);
    expect(err(await reverse(stepped, d, randomUUID()))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    // cơ sở dữ liệu cũng chặn khoản đảo sai số tiền
    await expect(
      e.db.q(
        `INSERT INTO core.landed_cost_entries (id, receipt_id, type_code, amount, method, payer, reversal_of_id, created_by)
         VALUES ($1, $2, 'BOC_XEP', -1, 'NET_WEIGHT', 'SUPPLIER', $3, $4)`,
        [randomUUID(), d.id, revId, e.masterId],
      ),
    ).rejects.toThrow();
  });

  it('sửa giá lô đã bán ở hai vị trí: phần còn tồn chỉnh vào từng vị trí, phần đã bán vào giá vốn', async () => {
    const { batch } = await received(10000, 40000); // 400.000đ
    await relocate(whLoc, loc2, batch, 4000, 160000);
    await move(loc2, batch, 'SALE_WHOLESALE', -1000, -40000);
    await move(whLoc, batch, 'SALE_WHOLESALE', -2000, -80000);
    const r = await stepped.post(`/admin/batches/${batch}/cost`, {
      version: await version(batch),
      invoice_amount: 500000,
      reason: 'Nhà cung cấp tính lại',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // tồn: kho 4 kg (160.000 → 200.000), kho lạnh 3 kg (120.000 → 150.000); 3 kg đã bán ⇒ 30.000 vào giá vốn
    expect(await tail(batch, 3)).toEqual([
      { t: 'COST_ADJUST', loc: [whLoc, loc2].sort()[0], cost: [whLoc, loc2].sort()[0] === whLoc ? 40000 : 30000 },
      { t: 'COST_ADJUST', loc: [whLoc, loc2].sort()[1], cost: [whLoc, loc2].sort()[1] === whLoc ? 40000 : 30000 },
      { t: 'COST_EXPENSE', loc: whLoc, cost: 30000 },
    ]);
    await valuesExact(batch);
    // lô bán hết rồi sửa giá ⇒ toàn bộ phần chênh vào giá vốn (không treo giá trị trên lô tồn 0)
    await move(whLoc, batch, 'SALE_WHOLESALE', -4000, -200000);
    await move(loc2, batch, 'SALE_WHOLESALE', -3000, -150000);
    const r2 = await stepped.post(`/admin/batches/${batch}/cost`, {
      version: await version(batch),
      invoice_amount: 480000,
      reason: 'Giảm giá sau',
    });
    expect(r2.status, JSON.stringify(r2.body)).toBe(200);
    expect(await tail(batch, 1)).toEqual([{ t: 'COST_EXPENSE', loc: whLoc, cost: -20000 }]);
    await valuesExact(batch);
  });

  it('lô có hàng trên đường điều chuyển ⇒ chưa sửa giá / đảo chi phí được; nhận xong thì được', async () => {
    const { receipt, batch } = await received(5000, 20000, 10000);
    await relocate(whLoc, transit, batch, 1000, 22000);
    expect(
      err(
        await e.master.post(`/admin/batches/${batch}/cost`, {
          version: await version(batch),
          invoice_amount: 110000,
          reason: 'Sửa',
        }),
      ),
    ).toEqual([409, 'INVALID_STATE_TRANSITION']);
    const entry = receipt.costs[0]?.id as string;
    expect(err(await reverse(stepped, receipt, entry))).toEqual([409, 'INVALID_STATE_TRANSITION']);
    await relocate(transit, loc2, batch, 1000, 22000);
    const ok = await e.master.post(`/admin/batches/${batch}/cost`, {
      version: await version(batch),
      invoice_amount: 110000,
      reason: 'Sửa',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    await valuesExact(batch);
  });

  it('trả nhà cung cấp: chi phí nhập không hoàn của phần trả vào chi phí; hủy phiếu trả đảo cả phần đó', async () => {
    const { batch } = await received(10000, 20000, 50000); // 200.000 + 50.000
    const r = await e.master.post('/admin/supplier-returns', {
      supplier_id: supplierId,
      location_id: whLoc,
      reason: 'Hàng dập',
      lines: [{ batch_id: batch, qty_g: 2000, refund_landed_amount: 4000 }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const done = await e.master.post(`/admin/supplier-returns/${r.body.id as string}/complete`, {
      version: r.body.version,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    // trả 2 kg: rời kho 40.000 tiền hàng + 4.000 chi phí hoàn; 6.000 chi phí không hoàn vào chi phí
    expect(await tail(batch, 3)).toEqual([
      { t: 'PURCHASE_RETURN', loc: whLoc, cost: -44000 },
      { t: 'COST_ADJUST', loc: whLoc, cost: -6000 },
      { t: 'COST_EXPENSE', loc: whLoc, cost: 6000 },
    ]);
    await valuesExact(batch);
    const c = await e.master.post(`/admin/supplier-returns/${r.body.id as string}/cancel`, {
      version: done.body.version,
      reason: 'Nhà cung cấp không nhận',
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    await valuesExact(batch);
    expect(
      (
        await e.db.q(
          `SELECT COALESCE(sum(cost_amount), 0)::int AS v FROM core.stock_movements WHERE batch_id = $1 AND movement_type = 'COST_EXPENSE'`,
          [batch],
        )
      )[0],
    ).toEqual({ v: 0 });
  });
  it('lô chờ giá đã bán một phần rồi mới nhập giá ⇒ giá trị phần đã bán vào giá vốn, phần còn tồn đúng', async () => {
    const r = await e.master.post('/admin/receipts', {
      supplier_id: supplierId,
      location_id: whLoc,
      lines: [{ sku_id: grape, containers: 1, container_tare_g: 0, gross_g: 10000 }],
    });
    expect(r.status).toBe(201);
    const done = await e.master.post(`/admin/receipts/${r.body.id as string}/complete`, { version: r.body.version });
    expect(done.status).toBe(200);
    const batch = (done.body as Body).lines[0]?.batch?.id as string;
    await e.db.q(
      `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, cost_amount,
         source_type, source_id, created_by)
       VALUES ($1, current_date, $2, $3, $4, 'SALE_WHOLESALE', -4000, NULL, 'test', $5, $6)`,
      [randomUUID(), whLoc, batch, grape, randomUUID(), e.masterId],
    );
    const set = await e.master.post(`/admin/batches/${batch}/cost`, {
      version: await version(batch),
      invoice_amount: 300000,
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(await tail(batch, 2)).toEqual([
      { t: 'COST_ADJUST', loc: whLoc, cost: 180000 },
      { t: 'COST_EXPENSE', loc: whLoc, cost: 120000 },
    ]);
    await valuesExact(batch);
  });

  it('đảo chi phí khi nhà cung cấp đã hoàn phần chi phí lớn hơn phần còn lại ⇒ chặn', async () => {
    const { receipt, batch } = await received(10000, 10000, 20000);
    const ret = await e.master.post('/admin/supplier-returns', {
      supplier_id: supplierId,
      location_id: whLoc,
      reason: 'Hàng dập',
      lines: [{ batch_id: batch, qty_g: 5000, refund_landed_amount: 15000 }],
    });
    expect(ret.status).toBe(201);
    const c = await e.master.post(`/admin/supplier-returns/${ret.body.id as string}/complete`, {
      version: ret.body.version,
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(err(await reverse(stepped, receipt, receipt.costs[0]?.id as string))).toEqual([
      409,
      'INVALID_STATE_TRANSITION',
    ]);
  });
  it('trả hàng → sửa giá → hủy phiếu trả ⇒ giá trị tồn theo giá mới, phần chi phí của phiếu trả không treo', async () => {
    const { batch } = await received(10000, 20000); // 200.000
    const ret = await e.master.post('/admin/supplier-returns', {
      supplier_id: supplierId,
      location_id: whLoc,
      reason: 'Hàng dập',
      lines: [{ batch_id: batch, qty_g: 5000 }],
    });
    expect(ret.status).toBe(201);
    const done = await e.master.post(`/admin/supplier-returns/${ret.body.id as string}/complete`, {
      version: ret.body.version,
    });
    expect(done.status).toBe(200);
    const set = await stepped.post(`/admin/batches/${batch}/cost`, {
      version: await version(batch),
      invoice_amount: 300000,
      reason: 'Nhà cung cấp tính lại',
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    await valuesExact(batch);
    const c = await e.master.post(`/admin/supplier-returns/${ret.body.id as string}/cancel`, {
      version: done.body.version,
      reason: 'Nhà cung cấp không nhận',
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    await valuesExact(batch); // 10 kg × giá mới = 300.000
    expect(
      (
        await e.db.q(
          `SELECT COALESCE(sum(cost_amount), 0)::int AS v FROM core.stock_movements WHERE batch_id = $1 AND movement_type <> 'COST_EXPENSE'`,
          [batch],
        )
      )[0],
    ).toEqual({ v: 300000 });
    // phần đã bán = 0 ⇒ tổng giá vốn ghi thẳng bằng 0
    expect(
      (
        await e.db.q(
          `SELECT COALESCE(sum(cost_amount), 0)::int AS v FROM core.stock_movements WHERE batch_id = $1 AND movement_type = 'COST_EXPENSE'`,
          [batch],
        )
      )[0],
    ).toEqual({ v: 0 });
  });

  it('cơ sở dữ liệu: khoản đảo không phân bổ / đổi chi phí lô có giá không ghi sổ ⇒ chặn lúc commit', async () => {
    const { receipt, batch } = await received(1000, 10000, 1000);
    const entry = receipt.costs[0]?.id as string;
    await expect(
      e.db.q(
        `INSERT INTO core.landed_cost_entries (id, receipt_id, type_code, amount, method, payer, reversal_of_id, created_by)
         VALUES ($1, $2, 'BOC_XEP', -1000, 'NET_WEIGHT', 'SUPPLIER', $3, $4)`,
        [randomUUID(), receipt.id, entry, e.masterId],
      ),
    ).rejects.toThrow(/phân bổ/);
    await expect(
      e.db.q(`UPDATE core.inventory_batches SET landed_extra_amount = 0 WHERE id = $1`, [batch]),
    ).rejects.toThrow();
  });
});
