import { randomBytes, randomUUID } from 'node:crypto';
import { Client as PgClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { vnDay } from '../src/common/stock-db';
import { invoiceAmount } from '../src/purchasing/receipts.service';
import { type AdminEnv, type Client, startAdminEnv } from './helpers/admin-env';
import { schemaErrors } from './helpers/contract';

// CP05 lát 2 — API phiếu nhận hàng nhà cung cấp trên PostgreSQL + Redis THẬT. Cổng: T27 (nhận ⇒ tồn +14.620 gam), T29
// (không hủy phiếu khi lô đã xuất tiếp), quyền giá nhập, phạm vi vị trí, vòng đời phiếu tạm / hoàn thành / hủy.
type Body = Record<string, unknown> & { id: string; version: number; status: string; lines: Line[] };
type Line = Record<string, unknown> & { id: string; batch: { id: string; code: string; status: string } | null };

describe('API phiếu nhận hàng (CP05 lát 2)', () => {
  let e: AdminEnv;
  let supplierId: string;
  let whLoc: string;
  let crateId: string; // thùng "5 kg", bì 200 gam
  let grape: string; // bán cân, hạn 10 ngày, cảnh báo trước 3, ngừng app trước 2
  let pineapple: string; // bán theo quả giá cố định (hàng đếm)
  let boxUnit: string; // đơn vị mua "thùng" của nho
  const err = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const ymd = () => vnDay().slice(2).replaceAll('-', '');

  beforeAll(async () => {
    e = await startAdminEnv();
    const q = e.db.q;
    supplierId = randomUUID();
    await q(`INSERT INTO core.suppliers (id, code, name, type) VALUES ($1, $2, 'Vườn nho Ninh Thuận', 'FARM')`, [
      supplierId,
      `N${e.hex()}`,
    ]);
    const wh = randomUUID();
    await q(`INSERT INTO core.warehouses (id, code, name) VALUES ($1, $2, 'Kho tổng')`, [wh, `K${e.hex()}`]);
    whLoc = randomUUID();
    await q(
      `INSERT INTO core.locations (id, warehouse_id, type, code, name) VALUES ($1, $2, 'COLD_ROOM', 'LANH', 'Kho lạnh')`,
      [whLoc, wh],
    );
    crateId = randomUUID();
    await q(`INSERT INTO core.container_types (id, code, name, tare_g) VALUES ($1, $2, 'Thùng 5 kg', 200)`, [
      crateId,
      `T${e.hex()}`,
    ]);
    const cat = randomUUID();
    await q(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${e.hex()}`]);
    const prod = randomUUID();
    await q(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, 'Nho')`, [prod, cat]);
    grape = randomUUID();
    await q(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type, shelf_life_days, alert_days_before_expiry,
         stop_app_days_before_expiry) VALUES ($1, $2, $3, 'Nho xanh', 'WEIGHT', 10, 3, 2)`,
      [grape, prod, `G-${e.hex()}`],
    );
    pineapple = randomUUID();
    await q(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type) VALUES ($1, $2, $3, 'Dứa', 'PIECE_FIXED')`,
      [pineapple, prod, `D-${e.hex()}`],
    );
    boxUnit = randomUUID();
    await q(
      `INSERT INTO core.sku_units (id, sku_id, unit_code, name, factor_g, is_variable, for_purchase)
       VALUES ($1, $2, 'BOX', 'Thùng', 5000, false, true)`,
      [boxUnit, grape],
    );
  }, 300_000);
  afterAll(async () => {
    await e?.close();
  });

  const crateLine = (extra: Record<string, unknown> = {}) => ({
    sku_id: grape,
    container_type_id: crateId,
    containers: 3,
    gross_g: 15220,
    ...extra,
  });
  const create = async (c: Client, body: Record<string, unknown>) => {
    const r = await c.post('/admin/receipts', { supplier_id: supplierId, location_id: whLoc, ...body });
    return r as { status: number; body: Body & { code?: string } };
  };
  const balance = async (batchId: string) =>
    (
      await e.db.q(
        `SELECT location_id, on_hand_g::int AS g, on_hand_units AS u FROM core.stock_balances WHERE batch_id = $1`,
        [batchId],
      )
    )[0];

  it('T27: 3 thùng "5 kg" cân cả bì 15,22 kg ⇒ tịnh 14,62 kg ⇒ hoàn thành tạo lô, tồn +14.620 gam, giá vốn theo giá/kg', async () => {
    const r = await create(e.master, { invoice_ref: 'HD-001', lines: [crateLine({ invoice_price_per_kg: 50000 })] });
    expect(r.status).toBe(201);
    expect(schemaErrors('Receipt', r.body)).toEqual([]);
    expect(r.body.code).toMatch(new RegExp(`^PN${ymd()}-\\d+$`));
    expect(r.body.status).toBe('DRAFT');
    const l = r.body.lines[0] as Line;
    expect([l['container_tare_g'], l['net_g'], l['accepted_g'], l['invoice_amount']]).toEqual([
      200, 14620, 14620, 731000,
    ]);
    // phiếu tạm chưa ghi kho
    expect(await e.db.q(`SELECT 1 FROM core.inventory_batches WHERE receipt_line_id = $1`, [l.id])).toHaveLength(0);

    const done = await e.master.post(`/admin/receipts/${r.body.id}/complete`, { version: r.body.version });
    expect(done.status).toBe(200);
    expect(schemaErrors('Receipt', done.body)).toEqual([]);
    const b = (done.body as Body).lines[0]?.batch;
    expect(b?.code).toMatch(new RegExp(`^B${ymd()}-\\d+$`));
    expect(b?.status).toBe('ACTIVE');
    expect(await balance(b?.id as string)).toEqual({ location_id: whLoc, g: 14620, u: 0 });
    const [batch] = await e.db.q(
      `SELECT invoice_amount::int AS amount, qty_in_g::int AS g, expiry_date::text AS exp, alert_date::text AS alert,
              stop_sell_app_date::text AS stop, supplier_id FROM core.inventory_batches WHERE id = $1`,
      [b?.id],
    );
    const exp = new Date(`${vnDay()}T00:00:00Z`);
    const plus = (n: number) => new Date(exp.getTime() + n * 86_400_000).toISOString().slice(0, 10);
    expect(batch).toEqual({
      amount: 731000,
      g: 14620,
      exp: plus(10),
      alert: plus(7),
      stop: plus(8),
      supplier_id: supplierId,
    });
    const mv = await e.db.q(
      `SELECT movement_type, qty_g::int AS g, cost_amount::int AS cost, source_type FROM core.stock_movements WHERE batch_id = $1`,
      [b?.id],
    );
    expect(mv).toEqual([{ movement_type: 'PURCHASE_IN', g: 14620, cost: 731000, source_type: 'goods_receipt' }]);
    // đã hoàn thành ⇒ không sửa, không hoàn thành lại
    const again = await e.master.post(`/admin/receipts/${r.body.id}/complete`, {
      version: (done.body as Body).version,
    });
    expect(err(again)).toEqual([409, 'INVALID_STATE_TRANSITION']);
    const patch = await e.master.patch(`/admin/receipts/${r.body.id}`, {
      version: (done.body as Body).version,
      note: 'x',
    });
    expect(err(patch)).toEqual([409, 'INVALID_STATE_TRANSITION']);
    const audit = await e.db.q(`SELECT action, after FROM audit.logs WHERE resource_id = $1 ORDER BY at, id`, [
      r.body.id,
    ]);
    expect(audit.map((a) => a['action'])).toEqual(['goods_receipt.create', 'goods_receipt.complete']);
    expect(JSON.stringify(audit)).not.toContain('50000'); // nhật ký không chứa giá nhập
  });

  it('kiểm hàng: đạt một phần ⇒ lô = tịnh − loại ra; không đạt ⇒ không tạo lô; hàng đếm tồn theo số quả; giá theo thùng', async () => {
    const r = await create(e.master, {
      lines: [
        crateLine({
          qc_result: 'PARTIAL',
          rejected_g: 620,
          reject_reason: 'dập',
          invoice_price_per_unit: 200000,
          sku_unit_id: boxUnit,
        }),
        crateLine({ qc_result: 'FAIL', reject_reason: 'úng' }),
        {
          sku_id: pineapple,
          gross_g: 12000,
          units: 10,
          qc_result: 'PARTIAL',
          rejected_units: 2,
          invoice_price_per_kg: 10000,
        },
      ],
    });
    expect(r.status).toBe(201);
    const done = await e.master.post(`/admin/receipts/${r.body.id}/complete`, { version: r.body.version });
    expect(done.status).toBe(200);
    const [partial, fail, count] = (done.body as Body).lines as [Line, Line, Line];
    expect(fail.batch).toBeNull();
    expect(fail['accepted_g']).toBe(0);
    expect(await balance(partial.batch?.id as string)).toMatchObject({ g: 14000, u: 0 });
    // 200.000 đ/thùng × 3 thùng × 14.000 / 14.620 = 574.555,4 ⇒ 574.555
    expect(partial['invoice_amount']).toBe(574555);
    // hàng đếm: tồn theo số quả (8), lô vẫn ghi khối lượng nhận
    expect(await balance(count.batch?.id as string)).toMatchObject({ g: 0, u: 8 });
    const [cb] = await e.db.q(
      `SELECT qty_in_g::int AS g, qty_in_units AS u FROM core.inventory_batches WHERE id = $1`,
      [count.batch?.id],
    );
    expect(cb).toEqual({ g: 9600, u: 8 }); // hàng đếm: phần loại ra không tính khối lượng (NC-37)
  });

  it('tính tiền hàng: làm tròn nửa lên tới đồng', () => {
    const base = { containers: 0, qcResult: 'PASS', invoicePricePerUnit: null, rejectedG: 0 };
    expect(invoiceAmount({ ...base, units: null, rejectedUnits: 0, netG: 1, invoicePricePerKg: 500n }, 'GRAM')).toBe(
      1n,
    ); // 0,5 ⇒ 1
    expect(invoiceAmount({ ...base, units: null, rejectedUnits: 0, netG: 1, invoicePricePerKg: 499n }, 'GRAM')).toBe(
      0n,
    );
    expect(
      invoiceAmount({ ...base, units: null, rejectedUnits: 0, netG: 1000, invoicePricePerKg: null }, 'GRAM'),
    ).toBeNull();
  });

  it('phiếu tạm: sửa dòng / thêm / xóa theo phiên bản; tịnh âm, loại ra quá tịnh, hàng đếm thiếu số quả bị từ chối', async () => {
    const r = await create(e.master, { lines: [crateLine()] });
    let v = r.body.version;
    const add = await e.master.post(`/admin/receipts/${r.body.id}/lines`, {
      version: v,
      line: crateLine({ containers: 1, gross_g: 5100 }),
    });
    expect(add.status).toBe(200);
    v = (add.body as Body).version;
    const stale = await e.master.post(`/admin/receipts/${r.body.id}/lines`, { version: v - 1, line: crateLine() });
    expect(err(stale)).toEqual([409, 'VERSION_CONFLICT']);
    const second = (add.body as Body).lines[1] as Line;
    expect(second['net_g']).toBe(4900);
    const upd = await e.master.patch(`/admin/receipts/${r.body.id}/lines/${second.id}`, {
      version: v,
      line: { gross_g: 5300, ripeness_stage: 3, brix_x10: [165, 170] },
    });
    expect(upd.status).toBe(200);
    expect(((upd.body as Body).lines[1] as Line)['net_g']).toBe(5100);
    v = (upd.body as Body).version;
    for (const bad of [
      { gross_g: 100 }, // tịnh âm
      { qc_result: 'PARTIAL', rejected_g: 999_999 },
      { qc_result: 'PARTIAL' }, // đạt một phần mà không ghi loại ra
    ]) {
      const x = await e.master.patch(`/admin/receipts/${r.body.id}/lines/${second.id}`, { version: v, line: bad });
      expect(err(x)).toEqual([400, 'INVALID_REQUEST']);
    }
    const noUnits = await e.master.post(`/admin/receipts/${r.body.id}/lines`, {
      version: v,
      line: { sku_id: pineapple, gross_g: 1000 },
    });
    expect(err(noUnits)).toEqual([400, 'INVALID_REQUEST']);
    const del = await e.master.delete(`/admin/receipts/${r.body.id}/lines/${second.id}?version=${v}`);
    expect(del.status).toBe(200);
    expect((del.body as Body).lines).toHaveLength(1);
    // xóa phiếu tạm (người tạo)
    const rm = await e.master.delete(`/admin/receipts/${r.body.id}`);
    expect(rm.status).toBe(200);
    expect((await e.master.get(`/admin/receipts/${r.body.id}`)).status).toBe(404);
    // phiếu rỗng không hoàn thành được
    const empty = await create(e.master, {});
    const c = await e.master.post(`/admin/receipts/${empty.body.id}/complete`, { version: empty.body.version });
    expect(err(c)).toEqual([400, 'INVALID_REQUEST']);
  });

  it('quyền giá nhập + phạm vi: người không có quyền giá không nhập / không xem giá; lô chờ giá; không nhận vào kho ngoài phạm vi', async () => {
    const sm = await e.storeManager({ grants: ['receipt:create'] });
    const shelf = randomUUID();
    await e.db.q(
      `INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho cửa hàng')`,
      [shelf, sm.storeId],
    );
    // kho tổng ngoài phạm vi (máy POS của cửa hàng)
    expect(err(await create(sm, { lines: [crateLine()] }))).toEqual([400, 'INVALID_REQUEST']);
    const priced = await create(sm, { location_id: shelf, lines: [crateLine({ invoice_price_per_kg: 1 })] });
    expect(err(priced)).toEqual([403, 'ACTION_FORBIDDEN']);
    const r = await create(sm, { location_id: shelf, lines: [crateLine()] });
    expect(r.status).toBe(201);
    expect(r.body['can_see_price']).toBe(false);
    expect(r.body.lines[0]).not.toHaveProperty('invoice_price_per_kg');
    const done = await sm.post(`/admin/receipts/${r.body.id}/complete`, { version: r.body.version });
    expect(done.status).toBe(200);
    expect((done.body as Body).lines[0]?.batch?.status).toBe('PENDING_COST');
    // Master xem được phiếu; người khác cửa hàng không thấy
    expect((await e.master.get(`/admin/receipts/${r.body.id}`)).status).toBe(200);
    const other = await e.storeManager({ grants: ['receipt:create'] });
    expect((await other.get(`/admin/receipts/${r.body.id}`)).status).toBe(404);
    const list = await other.get('/admin/receipts');
    expect(list.status).toBe(200);
    expect(schemaErrors('ReceiptList', list.body)).toEqual([]);
    expect((list.body as { items: { id: string }[] }).items.map((x) => x.id)).not.toContain(r.body.id);
    // người khác không xóa được phiếu tạm của mình
    const draft = await create(e.master, { location_id: shelf });
    expect(err(await sm.delete(`/admin/receipts/${draft.body.id}`))).toEqual([403, 'ACTION_FORBIDDEN']);
    // hủy phiếu chỉ Master
    expect((await sm.post(`/admin/receipts/${r.body.id}/cancel`, { version: 0, reason: 'nhầm' })).status).toBe(403);
  });

  it('T29: không hủy phiếu khi lô đã xuất tiếp; hủy được khi chưa ⇒ bút toán đảo, tồn về 0, lô hết hàng', async () => {
    const mk = async () => {
      const r = await create(e.master, { lines: [crateLine({ invoice_price_per_kg: 40000 })] });
      const d = await e.master.post(`/admin/receipts/${r.body.id}/complete`, { version: r.body.version });
      expect(d.status).toBe(200);
      return d.body as Body;
    };
    const sold = await mk();
    const batch = sold.lines[0]?.batch?.id as string;
    // xuất tiếp (bán sỉ 1 kg) — luồng bán chưa có API ⇒ ghi thẳng sổ kho
    await e.db.q(
      `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, cost_amount,
         source_type, source_id, created_by)
       VALUES ($1, current_date, $2, $3, $4, 'SALE_WHOLESALE', -1000, -40000, 'wholesale_order', $5, $6)`,
      [randomUUID(), whLoc, batch, grape, randomUUID(), e.masterId],
    );
    const blocked = await e.master.post(`/admin/receipts/${sold.id}/cancel`, {
      version: sold.version,
      reason: 'Nhập nhầm',
    });
    expect(err(blocked)).toEqual([422, 'DOCUMENT_HAS_DOWNSTREAM']);
    expect(await balance(batch)).toMatchObject({ g: 13620 });

    const ok = await mk();
    const b2 = ok.lines[0]?.batch?.id as string;
    const shortReason = await e.master.post(`/admin/receipts/${ok.id}/cancel`, { version: ok.version, reason: 'ab' });
    expect(err(shortReason)).toEqual([400, 'INVALID_REQUEST']);
    const c = await e.master.post(`/admin/receipts/${ok.id}/cancel`, {
      version: ok.version,
      reason: 'Nhập nhầm nhà cung cấp',
    });
    expect(c.status).toBe(200);
    expect(schemaErrors('Receipt', c.body)).toEqual([]);
    expect([(c.body as Body).status, (c.body as Body)['cancel_reason']]).toEqual([
      'CANCELLED',
      'Nhập nhầm nhà cung cấp',
    ]);
    expect(await balance(b2)).toMatchObject({ g: 0 });
    const mv = await e.db.q(
      `SELECT qty_g::int AS g, cost_amount::int AS cost, reversal_of_id IS NOT NULL AS rev
         FROM core.stock_movements WHERE batch_id = $1 ORDER BY created_at, rev`,
      [b2],
    );
    expect(mv).toEqual([
      { g: 14620, cost: 584800, rev: false },
      { g: -14620, cost: -584800, rev: true },
    ]);
    const [st] = await e.db.q(`SELECT status FROM core.inventory_batches WHERE id = $1`, [b2]);
    expect(st).toEqual({ status: 'DEPLETED' });
    // hủy rồi không hủy lại
    const twice = await e.master.post(`/admin/receipts/${ok.id}/cancel`, {
      version: (c.body as Body).version,
      reason: 'lần hai',
    });
    expect(err(twice)).toEqual([409, 'INVALID_STATE_TRANSITION']);
  });

  it('hủy phiếu song song với bán sỉ cùng lô (chưa commit): hủy chờ, thấy phát sinh ⇒ 422, không khóa chết', async () => {
    const r = await create(e.master, { lines: [crateLine({ invoice_price_per_kg: 40000 })] });
    const d = (await e.master.post(`/admin/receipts/${r.body.id}/complete`, { version: r.body.version })).body as Body;
    const batch = d.lines[0]?.batch?.id as string;
    const c = new PgClient({ connectionString: e.db.roleUrl('app_rw') });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, cost_amount,
           source_type, source_id, created_by)
         VALUES ($1, current_date, $2, $3, $4, 'SALE_WHOLESALE', -500, -20000, 'wholesale_order', $5, $6)`,
        [randomUUID(), whLoc, batch, grape, randomUUID(), e.masterId],
      );
      const pending = e.master
        .post(`/admin/receipts/${d.id}/cancel`, { version: d.version, reason: 'Nhập nhầm' })
        .then((x) => x);
      // chờ tới khi lệnh hủy THỰC SỰ đang chờ khóa (không dựa vào thời gian cố định)
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        const w = await e.db.q(
          `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%inventory_batches%FOR UPDATE%'`,
        );
        waiting = w.length > 0;
        if (!waiting) await new Promise((res) => setTimeout(res, 50));
      }
      expect(waiting).toBe(true);
      await c.query('COMMIT');
      expect(err(await pending)).toEqual([422, 'DOCUMENT_HAS_DOWNSTREAM']);
    } finally {
      await c.end();
    }
    expect(await balance(batch)).toMatchObject({ g: 14120 });
  });

  it('danh sách: lọc trạng thái + trang sau', async () => {
    const a = await create(e.master, {});
    const b = await create(e.master, {});
    const p1 = await e.master.get('/admin/receipts?status=DRAFT&limit=1');
    expect(p1.status).toBe(200);
    const body = p1.body as { items: { id: string; status: string }[]; next_after: string };
    expect(body.items[0]?.id).toBe(b.body.id);
    const p2 = await e.master.get(`/admin/receipts?status=DRAFT&limit=1&after=${body.next_after}`);
    expect((p2.body as { items: { id: string }[] }).items[0]?.id).toBe(a.body.id);
    expect(body.items.every((x) => x.status === 'DRAFT')).toBe(true);
    // tìm kiếm có ký tự đại diện LIKE không làm khớp tất cả
    const pct = await e.master.get('/admin/receipts?q=%25');
    expect((pct.body as { items: unknown[] }).items).toHaveLength(0);
  });

  it('hàng đếm có giá theo thùng mà không cân ⇒ tiền hàng theo số nhận (không bao giờ 0); hàng cân không ghi số quả vào sổ kho', async () => {
    const pineBox = randomUUID();
    await e.db.q(
      `INSERT INTO core.sku_units (id, sku_id, unit_code, name, factor_units, for_purchase) VALUES ($1, $2, 'BOX', 'Thùng', 20, true)`,
      [pineBox, pineapple],
    );
    const r = await create(e.master, {
      lines: [
        {
          sku_id: pineapple,
          sku_unit_id: pineBox,
          containers: 2,
          units: 40,
          qc_result: 'PARTIAL',
          rejected_units: 4,
          invoice_price_per_unit: 300000,
        },
        crateLine({ units: 90, avg_piece_g: 162 }),
      ],
    });
    expect(r.status).toBe(201);
    // 300.000 × 2 thùng × 36 / 40 = 540.000
    expect(r.body.lines[0]?.['invoice_amount']).toBe(540000);
    const d = (await e.master.post(`/admin/receipts/${r.body.id}/complete`, { version: r.body.version })).body as Body;
    const [pine, grapeLine] = d.lines as [Line, Line];
    expect(pine.batch?.status).toBe('ACTIVE');
    const [mv] = await e.db.q(
      `SELECT qty_g::int AS g, qty_units AS u, cost_amount::int AS cost FROM core.stock_movements WHERE batch_id = $1`,
      [pine.batch?.id],
    );
    expect(mv).toEqual({ g: 0, u: 36, cost: 540000 });
    // nho bán cân có đếm 90 quả: sổ kho chỉ ghi gam; lô vẫn giữ số quả làm thông tin
    expect(await balance(grapeLine.batch?.id as string)).toMatchObject({ g: 14620, u: 0 });
    const [gb] = await e.db.q(`SELECT qty_in_units AS u FROM core.inventory_batches WHERE id = $1`, [
      grapeLine.batch?.id,
    ]);
    expect(gb).toEqual({ u: 90 });
    // hàng đếm giá theo kg mà không cân ⇒ từ chối
    const kg = await create(e.master, { lines: [{ sku_id: pineapple, units: 10, invoice_price_per_kg: 20000 }] });
    expect(err(kg)).toEqual([400, 'INVALID_REQUEST']);
  });

  it('dòng của phiếu khác ⇒ 404; sửa giá / đổi mặt hàng dòng có giá cần quyền ghi giá; ngày không có thật / trước ngày nhận bị từ chối', async () => {
    const a = await create(e.master, { lines: [crateLine({ invoice_price_per_kg: 30000 })] });
    const b = await create(e.master, { lines: [crateLine()] });
    const foreign = await e.master.patch(`/admin/receipts/${b.body.id}/lines/${a.body.lines[0]?.id}`, {
      version: b.body.version,
      line: { gross_g: 15300 },
    });
    expect(err(foreign)).toEqual([404, 'RESOURCE_NOT_FOUND']);
    const del = await e.master.delete(
      `/admin/receipts/${b.body.id}/lines/${a.body.lines[0]?.id}?version=${b.body.version}`,
    );
    expect(err(del)).toEqual([404, 'RESOURCE_NOT_FOUND']);

    // cửa hàng trưởng (có quyền tạo phiếu, không có quyền giá) sửa phiếu có giá tại cửa hàng của mình
    const sm = await e.storeManager({ grants: ['receipt:create'] });
    const loc = randomUUID();
    await e.db.q(
      `INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`,
      [loc, sm.storeId],
    );
    const priced = await create(e.master, { location_id: loc, lines: [crateLine({ invoice_price_per_kg: 30000 })] });
    const line = priced.body.lines[0]?.id as string;
    const v = priced.body.version;
    for (const change of [
      { invoice_price_per_kg: 1 },
      { invoice_price_per_unit: 1 },
      { sku_id: pineapple, units: 5 },
    ]) {
      const x = await sm.patch(`/admin/receipts/${priced.body.id}/lines/${line}`, { version: v, line: change });
      expect(err(x)).toEqual([403, 'ACTION_FORBIDDEN']);
    }
    // sửa trường không liên quan giá: được; giá cũ giữ nguyên
    const ok = await sm.patch(`/admin/receipts/${priced.body.id}/lines/${line}`, {
      version: v,
      line: { gross_g: 15300 },
    });
    expect(ok.status).toBe(200);
    const [kept] = await e.db.q(`SELECT invoice_price_per_kg::int AS p FROM core.goods_receipt_lines WHERE id = $1`, [
      line,
    ]);
    expect(kept).toEqual({ p: 30000 });

    for (const expiry of ['2027-02-31', '2027-13-01', '2020-01-01']) {
      const x = await create(e.master, { lines: [crateLine({ expiry_date: expiry })] });
      expect(err(x)).toEqual([400, 'INVALID_REQUEST']);
    }
    const future = await create(e.master, { received_at: new Date(Date.now() + 3_600_000).toISOString() });
    expect(err(future)).toEqual([400, 'INVALID_REQUEST']);
  });

  it('máy bán hàng của cửa hàng không thấy phiếu ở kho tổng', async () => {
    const r = await create(e.master, { lines: [crateLine()] });
    const sm = await e.storeManager();
    expect(err(await sm.get(`/admin/receipts/${r.body.id}`))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    const list = await sm.get(`/admin/receipts?location_id=${whLoc}`);
    expect((list.body as { items: unknown[] }).items).toHaveLength(0);
    const all = await sm.get('/admin/receipts?limit=200');
    expect((all.body as { items: { id: string }[] }).items.map((x) => x.id)).not.toContain(r.body.id);
  });

  it('T29 (nhánh phiếu trả): lô đã nằm trên phiếu trả nhà cung cấp ⇒ không hủy phiếu nhận', async () => {
    const r = await create(e.master, { lines: [crateLine({ invoice_price_per_kg: 30000 })] });
    const d = (await e.master.post(`/admin/receipts/${r.body.id}/complete`, { version: r.body.version })).body as Body;
    const batch = d.lines[0]?.batch?.id as string;
    const ret = randomUUID();
    await e.db.q(
      `INSERT INTO core.supplier_returns (id, code, supplier_id, location_id, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [ret, `PT${ymd()}-${Math.floor(Math.random() * 900000) + 1}`, supplierId, whLoc, e.masterId],
    );
    await e.db.q(
      `INSERT INTO core.supplier_return_lines (id, return_id, batch_id, sku_id, qty_g) VALUES ($1, $2, $3, $4, 1000)`,
      [randomUUID(), ret, batch, grape],
    );
    const c = await e.master.post(`/admin/receipts/${d.id}/cancel`, { version: d.version, reason: 'Nhập nhầm' });
    expect(err(c)).toEqual([422, 'DOCUMENT_HAS_DOWNSTREAM']);
  });
  /** ảnh chụp sẵn trong kho file (READY) — mặc định của Master, chụp bằng camera, loại ảnh nhận hàng */
  const pic = async (o: { owner?: string; source?: string; kind?: string } = {}) => {
    const id = randomUUID();
    const sha = randomBytes(32);
    await e.db.q(
      `INSERT INTO core.files (id, kind, mime, storage_key, final_key, declared_bytes, declared_sha256, bytes, sha256, status,
                               capture_source, captured_at, created_by, completed_at)
       VALUES ($1, $2, 'image/jpeg', $3, $4, 100, $5, 100, $5, 'READY', $6, now(), $7, now())`,
      [
        id,
        o.kind ?? 'PHOTO_RECEIPT',
        `files/t/${id}`,
        `final/t/${id}`,
        sha,
        o.source ?? 'CAMERA',
        o.owner ?? e.masterId,
      ],
    );
    return id;
  };
  it('NC-43: ảnh thùng hàng / chứng từ gắn phiếu tạm (cả phiếu hoặc dòng) ⇒ chi tiết kèm ảnh; kiểm nguồn ảnh, quyền, trạng thái', async () => {
    const r = await create(e.master, { lines: [crateLine()] });
    expect(r.status).toBe(201);
    const add = (b: Record<string, unknown>) => e.master.post(`/admin/receipts/${r.body.id}/photos`, b);
    // ảnh chọn từ thư viện / ảnh của người khác / sai loại ⇒ từ chối
    expect(err(await add({ version: r.body.version, file_id: await pic({ source: 'GALLERY' }) }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    const sm = await e.storeManager();
    expect(err(await add({ version: r.body.version, file_id: await pic({ owner: sm.userId }) }))).toEqual([
      404,
      'RESOURCE_NOT_FOUND',
    ]);
    expect(err(await add({ version: r.body.version, file_id: await pic({ kind: 'PHOTO_PRODUCT' }) }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    expect(err(await add({ version: r.body.version + 3, file_id: await pic() }))).toEqual([409, 'VERSION_CONFLICT']);
    const doc = await pic();
    const a = await add({ version: r.body.version, file_id: doc, role: 'DOCUMENT' });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(schemaErrors('Receipt', a.body)).toEqual([]);
    const lineId = (a.body as Body).lines[0]?.id as string;
    const goods = await pic({ kind: 'PHOTO_WEIGHT' });
    const b = await add({ version: (a.body as Body).version, file_id: goods, line_id: lineId });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    // cửa hàng trưởng (không có quyền phiếu nhận ở kho) không gắn / không thấy phiếu
    expect(
      (
        await sm.post(`/admin/receipts/${r.body.id}/photos`, {
          version: (b.body as Body).version,
          file_id: await pic({ owner: sm.userId }),
        })
      ).status,
    ).toBe(403);
    const det = await e.master.get(`/admin/receipts/${r.body.id}`);
    expect(schemaErrors('Receipt', det.body)).toEqual([]);
    expect((det.body as { photos: unknown[] }).photos).toEqual([
      expect.objectContaining({ file_id: doc, line_id: null, role: 'DOCUMENT' }),
      expect.objectContaining({ file_id: goods, line_id: lineId, role: 'GOODS' }),
    ]);
    // tải ảnh theo phiếu: qua kiểm quyền ⇒ chưa cấu hình kho file (503); ảnh không thuộc phiếu ⇒ 404; người ngoài ⇒ 404
    const url = (c: Client, f: string) => c.get(`/admin/receipts/${r.body.id}/photos/${f}/download-url`);
    expect(err(await url(e.master, goods))).toEqual([503, 'CONFIGURATION_NOT_READY']);
    expect(err(await url(e.master, await pic()))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    expect(err(await url(sm, goods))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    // hoàn thành ⇒ không gắn thêm
    const done = await e.master.post(`/admin/receipts/${r.body.id}/complete`, { version: (b.body as Body).version });
    expect(done.status).toBe(200);
    expect(err(await add({ version: (done.body as Body).version, file_id: await pic() }))).toEqual([
      409,
      'INVALID_STATE_TRANSITION',
    ]);
    const audit = await e.db.q(
      `SELECT count(*)::int AS n FROM audit.logs WHERE action = 'goods_receipt.photo_add' AND resource_id = $1`,
      [r.body.id],
    );
    expect(audit[0]?.['n']).toBe(2);
  });
  it('NC-43: ảnh chứng từ giao (in giá nhập) chỉ người xem được giá hoặc chính người chụp thấy; gỡ ảnh của mình; xóa dòng có ảnh ⇒ ghi nhật ký', async () => {
    const a = await e.storeManager({ grants: ['receipt:read', 'receipt:create'] });
    const b = await e.storeManager({ grants: ['receipt:read', 'receipt:create'], storeId: a.storeId });
    const loc = randomUUID();
    await e.db.q(`INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`, [
      loc,
      a.storeId,
    ]);
    const r = await create(a, { location_id: loc, lines: [crateLine()] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = r.body.id;
    const lineId = r.body.lines[0]?.id as string;
    const doc = await pic({ owner: a.userId });
    const goods = await pic({ owner: a.userId });
    const onLine = await pic({ owner: a.userId, kind: 'PHOTO_WEIGHT' });
    let v = r.body.version;
    for (const [f, extra] of [
      [doc, { role: 'DOCUMENT' }],
      [goods, {}],
      [onLine, { line_id: lineId }],
    ] as const) {
      const x = await a.post(`/admin/receipts/${id}/photos`, { version: v, file_id: f, ...extra });
      expect(x.status, JSON.stringify(x.body)).toBe(200);
      v = (x.body as Body).version;
    }
    const ids = async (c: Client) =>
      ((await c.get(`/admin/receipts/${id}`)).body as { photos: { file_id: string }[] }).photos.map((x) => x.file_id);
    expect(await ids(a)).toEqual([doc, goods, onLine]); // người chụp
    expect(await ids(e.master)).toEqual([doc, goods, onLine]); // có quyền xem giá nhập
    expect(await ids(b)).toEqual([goods, onLine]); // cùng cửa hàng, không xem được giá
    const url = (c: Client, f: string) => c.get(`/admin/receipts/${id}/photos/${f}/download-url`);
    expect(err(await url(b, doc))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    expect(err(await url(b, goods))).toEqual([503, 'CONFIGURATION_NOT_READY']);
    expect(err(await url(a, doc))).toEqual([503, 'CONFIGURATION_NOT_READY']);

    // gỡ ảnh: chỉ ảnh do mình chụp; sai phiên bản ⇒ 409
    const del = (c: Client, f: string, ver: number) => c.delete(`/admin/receipts/${id}/photos/${f}?version=${ver}`);
    expect(err(await del(b, goods, v))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    expect(err(await del(a, goods, v + 5))).toEqual([409, 'VERSION_CONFLICT']);
    const d = await del(a, goods, v);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(schemaErrors('Receipt', d.body)).toEqual([]);
    expect((d.body as { photos: { file_id: string }[] }).photos.map((x) => x.file_id)).toEqual([doc, onLine]);
    v = (d.body as Body).version;

    // xóa dòng có ảnh ⇒ ảnh của dòng gỡ theo, nhật ký ghi mã ảnh
    const rl = await a.delete(`/admin/receipts/${id}/lines/${lineId}?version=${v}`);
    expect(rl.status, JSON.stringify(rl.body)).toBe(200);
    expect(await ids(a)).toEqual([doc]);
    const logs = await e.db.q(
      `SELECT before FROM audit.logs WHERE action = 'goods_receipt.photo_remove' AND resource_id = $1 ORDER BY at, id`,
      [id],
    );
    expect(logs.map((x) => x['before'])).toEqual([{ file: goods }, { files: [onLine], line: lineId }]);
  });
});
