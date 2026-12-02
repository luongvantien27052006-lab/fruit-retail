import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AdminEnv, startAdminEnv } from './helpers/admin-env';
import { schemaErrors } from './helpers/contract';

// CP05 lát 4 — trả hàng nhà cung cấp + tem lô (§21.3.2, §21.3.5, §5.3). Cổng: T31 (trả 20% lô có chi phí xe 500.000đ ⇒
// gợi ý chi phí nhập hoàn lại 100.000đ, sửa được).
type Ret = {
  id: string;
  version: number;
  status: string;
  lines: (Record<string, unknown> & { id: string })[];
} & Record<string, unknown>;

describe('Trả hàng nhà cung cấp + tem lô (CP05 lát 4)', () => {
  let e: AdminEnv;
  let supplierId: string;
  let otherSupplier: string;
  let whLoc: string;
  let grape: string;
  let batch: string; // 10 kg, tiền hàng 300.000đ, chi phí xe lạnh 500.000đ (hoàn lại) + bốc xếp 100.000đ (không hoàn)
  const err = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];

  beforeAll(async () => {
    e = await startAdminEnv();
    const q = e.db.q;
    supplierId = randomUUID();
    otherSupplier = randomUUID();
    for (const s of [supplierId, otherSupplier])
      await q(`INSERT INTO core.suppliers (id, code, name, type) VALUES ($1, $2, 'Vườn', 'FARM')`, [s, `N${e.hex()}`]);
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
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type, shelf_life_days) VALUES ($1, $2, $3, 'Nho <xanh>', 'WEIGHT', 10)`,
      [grape, prod, `G-${e.hex()}`],
    );
    batch = await receiveBatch(supplierId, true);
  }, 300_000);
  afterAll(async () => {
    await e?.close();
  });

  async function receiveBatch(supplier: string, withCosts: boolean) {
    let r = (
      await e.master.post('/admin/receipts', {
        supplier_id: supplier,
        location_id: whLoc,
        lines: [{ sku_id: grape, containers: 0, gross_g: 10000, invoice_price_per_kg: 30000 }],
      })
    ).body as { id: string; version: number };
    if (withCosts)
      for (const [type_code, amount] of [
        ['XE_LANH', 500000],
        ['BOC_XEP', 100000],
      ] as const)
        r = (
          await e.master.post(`/admin/receipts/${r.id}/costs`, {
            version: r.version,
            entry_id: randomUUID(),
            type_code,
            amount,
            method: 'NET_WEIGHT',
          })
        ).body as { id: string; version: number };
    const d = await e.master.post(`/admin/receipts/${r.id}/complete`, { version: r.version });
    expect(d.status).toBe(200);
    return (d.body as { lines: { batch: { id: string } }[] }).lines[0]?.batch.id as string;
  }
  const balance = async (b: string) =>
    (
      await e.db.q(`SELECT on_hand_g::int AS g FROM core.stock_balances WHERE batch_id = $1 AND location_id = $2`, [
        b,
        whLoc,
      ])
    )[0]?.['g'];
  const create = (lines: Record<string, unknown>[], supplier = supplierId) =>
    e.master.post('/admin/supplier-returns', { supplier_id: supplier, location_id: whLoc, reason: 'Hàng dập', lines });

  it('T31: trả 20% lô có chi phí xe lạnh 500.000đ ⇒ gợi ý hoàn lại 100.000đ (bốc xếp không hoàn); sửa được; hoàn thành trừ tồn', async () => {
    const r = await create([{ batch_id: batch, qty_g: 2000 }]);
    expect(r.status).toBe(201);
    expect(schemaErrors('SupplierReturn', r.body)).toEqual([]);
    const ret = r.body as Ret;
    expect(ret['code']).toMatch(/^PT\d{6}-\d+$/);
    expect(ret.lines[0]?.['refund_landed_amount']).toBe(100000);
    // sửa được (người có quyền ghi giá)
    const upd = await e.master.patch(`/admin/supplier-returns/${ret.id}/lines/${ret.lines[0]?.id}`, {
      version: ret.version,
      line: { refund_landed_amount: 80000 },
    });
    expect(upd.status).toBe(200);
    expect((upd.body as Ret).lines[0]?.['refund_landed_amount']).toBe(80000);
    // vượt chi phí nhập của lô ⇒ từ chối
    const over = await e.master.patch(`/admin/supplier-returns/${ret.id}/lines/${ret.lines[0]?.id}`, {
      version: (upd.body as Ret).version,
      line: { refund_landed_amount: 600001 },
    });
    expect(err(over)).toEqual([400, 'INVALID_REQUEST']);
    // đổi lượng mà không gửi chi phí ⇒ tính lại gợi ý (3 kg ⇒ 150.000đ)
    const qty = await e.master.patch(`/admin/supplier-returns/${ret.id}/lines/${ret.lines[0]?.id}`, {
      version: (upd.body as Ret).version,
      line: { qty_g: 3000 },
    });
    expect((qty.body as Ret).lines[0]?.['refund_landed_amount']).toBe(150000);
    const done = await e.master.post(`/admin/supplier-returns/${ret.id}/complete`, {
      version: (qty.body as Ret).version,
    });
    expect(done.status).toBe(200);
    expect(await balance(batch)).toBe(7000);
    const [mv] = await e.db.q(
      `SELECT qty_g::int AS g, cost_amount::int AS cost FROM core.stock_movements WHERE source_type = 'supplier_return' AND source_id = $1`,
      [ret.id],
    );
    // tiền hàng 30% × 300.000 = 90.000 + chi phí hoàn lại 150.000
    expect(mv).toEqual({ g: -3000, cost: -240000 });
    // hủy (Master) ⇒ hàng quay lại
    const c = await e.master.post(`/admin/supplier-returns/${ret.id}/cancel`, {
      version: (done.body as Ret).version,
      reason: 'Nhà cung cấp không nhận',
    });
    expect(c.status).toBe(200);
    expect((c.body as Ret).status).toBe('CANCELLED');
    expect(await balance(batch)).toBe(10000);
  });

  it('kiểm: lô của nhà cung cấp khác / trả quá lượng nhập bị từ chối; hoàn thành thiếu tồn ⇒ 422; người không có quyền giá không sửa chi phí hoàn lại', async () => {
    const other = await receiveBatch(otherSupplier, false);
    expect(err(await create([{ batch_id: other, qty_g: 100 }]))).toEqual([400, 'INVALID_REQUEST']);
    expect(err(await create([{ batch_id: batch, qty_g: 10001 }]))).toEqual([400, 'INVALID_REQUEST']);
    expect(err(await create([{ batch_id: batch }]))).toEqual([400, 'INVALID_REQUEST']);
    // tồn còn 9.000 sau khi bán 1 kg ⇒ trả 9.500 thiếu tồn khi hoàn thành
    await e.db.q(
      `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, cost_amount,
         source_type, source_id, created_by)
       VALUES ($1, current_date, $2, $3, $4, 'SALE_WHOLESALE', -1000, -30000, 'wholesale_order', $5, $6)`,
      [randomUUID(), whLoc, batch, grape, randomUUID(), e.masterId],
    );
    const r = (await create([{ batch_id: batch, qty_g: 9500 }])).body as Ret;
    expect(err(await e.master.post(`/admin/supplier-returns/${r.id}/complete`, { version: r.version }))).toEqual([
      422,
      'STOCK_INSUFFICIENT',
    ]);
    // cửa hàng trưởng (có quyền tạo phiếu, không có quyền giá) tại kho cửa hàng: không ghi được chi phí hoàn lại, không thấy
    const sm = await e.storeManager({ grants: ['receipt:create'] });
    const shopLoc = randomUUID();
    await e.db.q(
      `INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`,
      [shopLoc, sm.storeId],
    );
    // lô chưa có ở kho cửa hàng ⇒ không thấy; chuyển 500 gam về cửa hàng (luồng điều chuyển CP06 ⇒ ghi thẳng sổ kho)
    expect(
      err(
        await sm.post('/admin/supplier-returns', {
          supplier_id: supplierId,
          location_id: shopLoc,
          lines: [{ batch_id: batch, qty_g: 100 }],
        }),
      ),
    ).toEqual([400, 'INVALID_REQUEST']);
    await e.db.q(
      `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, cost_amount,
         source_type, source_id, created_by)
       VALUES ($1, current_date, $2, $3, $4, 'TRANSFER_IN', 500, 15000, 'transfer', $5, $6)`,
      [randomUUID(), shopLoc, batch, grape, randomUUID(), e.masterId],
    );
    const mine = await sm.post('/admin/supplier-returns', {
      supplier_id: supplierId,
      location_id: shopLoc,
      lines: [{ batch_id: batch, qty_g: 100, refund_landed_amount: 1 }],
    });
    expect(err(mine)).toEqual([403, 'ACTION_FORBIDDEN']);
    const ok = await sm.post('/admin/supplier-returns', {
      supplier_id: supplierId,
      location_id: shopLoc,
      lines: [{ batch_id: batch, qty_g: 100 }],
    });
    expect(ok.status).toBe(201);
    expect((ok.body as Ret).lines[0]).not.toHaveProperty('refund_landed_amount');
    // phiếu trả ở kho tổng không thấy được
    expect(err(await sm.get(`/admin/supplier-returns/${r.id}`))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    // hủy chỉ Master
    expect(
      (await sm.post(`/admin/supplier-returns/${(ok.body as Ret).id}/cancel`, { version: 0, reason: 'abc' })).status,
    ).toBe(403);
  });

  it('lô chờ giá không trả được tới khi có giá; trùng lô trong một phiếu ⇒ 400; trả nhiều lần không trừ quá tiền hàng; trần chi phí hoàn lại lũy kế', async () => {
    // lô chờ giá (không giá nhập, không chi phí)
    const r0 = (
      await e.master.post('/admin/receipts', {
        supplier_id: supplierId,
        location_id: whLoc,
        lines: [{ sku_id: grape, containers: 0, gross_g: 3000 }],
      })
    ).body as { id: string; version: number };
    const d0 = (await e.master.post(`/admin/receipts/${r0.id}/complete`, { version: r0.version })).body as {
      lines: { batch: { id: string } }[];
    };
    const pending = d0.lines[0]?.batch.id as string;
    const p = (await create([{ batch_id: pending, qty_g: 1000 }])).body as Ret;
    expect(err(await e.master.post(`/admin/supplier-returns/${p.id}/complete`, { version: p.version }))).toEqual([
      409,
      'INVALID_STATE_TRANSITION',
    ]);
    expect(
      err(
        await create([
          { batch_id: batch, qty_g: 10 },
          { batch_id: batch, qty_g: 20 },
        ]),
      ),
    ).toEqual([400, 'INVALID_REQUEST']);
    // lô 3.000 gam, tiền hàng 101đ: trả 3 lần × 1.000 gam ⇒ 34 + 33 + 34 = đúng 101 (không 34 × 3 = 102)
    const [bv] = await e.db.q(`SELECT version FROM core.inventory_batches WHERE id = $1`, [pending]);
    expect(
      (await e.master.post(`/admin/batches/${pending}/cost`, { version: bv?.['version'], invoice_amount: 101 })).status,
    ).toBe(200);
    const costs: number[] = [];
    for (let i = 0; i < 3; i++) {
      const x = (await create([{ batch_id: pending, qty_g: 1000 }])).body as Ret;
      const done = await e.master.post(`/admin/supplier-returns/${x.id}/complete`, { version: x.version });
      expect(done.status).toBe(200);
      const [mv] = await e.db.q(
        `SELECT cost_amount::int AS c FROM core.stock_movements WHERE source_type = 'supplier_return' AND source_id = $1`,
        [x.id],
      );
      costs.push(-(mv?.['c'] as number));
    }
    expect(costs.reduce((s, x) => s + x, 0)).toBe(101);
    // trần chi phí hoàn lại lũy kế: lô chính có chi phí nhập 600.000; trả lần 1 hoàn 590.000, lần 2 hoàn 20.000 ⇒ vượt
    const a = (await create([{ batch_id: batch, qty_g: 100, refund_landed_amount: 590000 }])).body as Ret;
    expect((await e.master.post(`/admin/supplier-returns/${a.id}/complete`, { version: a.version })).status).toBe(200);
    const b2 = (await create([{ batch_id: batch, qty_g: 100, refund_landed_amount: 20000 }])).body as Ret;
    expect(err(await e.master.post(`/admin/supplier-returns/${b2.id}/complete`, { version: b2.version }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
  });

  it('tem lô: trang HTML có mã QR + mã lô, thoát ký tự HTML, CSP không script; lô ngoài phạm vi ⇒ 404', async () => {
    const r = await e.master.post('/admin/batch-labels', { batch_ids: [batch], copies: 3 });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/html/);
    expect(r.headers['content-security-policy']).toContain('sandbox');
    expect(r.headers['x-label-count']).toBe('3');
    const page = r.text;
    const [code] = await e.db.q(`SELECT code FROM core.inventory_batches WHERE id = $1`, [batch]);
    expect(page).toContain(code?.['code'] as string);
    expect(page).toContain('<svg');
    expect(page).toContain('Nho &lt;xanh&gt;');
    expect(page).not.toContain('<script');
    const sm = await e.storeManager();
    expect(err(await sm.post('/admin/batch-labels', { batch_ids: [batch] }))).toEqual([404, 'RESOURCE_NOT_FOUND']);
  });

  it('phiếu trả đã hủy không còn chặn hủy phiếu nhận (cặp phát sinh đã đảo)', async () => {
    const b = await receiveBatch(supplierId, false);
    const [rc] = await e.db.q(
      `SELECT r.id, r.version FROM core.goods_receipts r JOIN core.goods_receipt_lines l ON l.receipt_id = r.id
         JOIN core.inventory_batches x ON x.receipt_line_id = l.id WHERE x.id = $1`,
      [b],
    );
    const ret = (await create([{ batch_id: b, qty_g: 1000 }])).body as Ret;
    const done = (await e.master.post(`/admin/supplier-returns/${ret.id}/complete`, { version: ret.version }))
      .body as Ret;
    const c = await e.master.post(`/admin/supplier-returns/${ret.id}/cancel`, {
      version: done.version,
      reason: 'Trả nhầm',
    });
    expect(c.status).toBe(200);
    const cancel = await e.master.post(`/admin/receipts/${rc?.['id']}/cancel`, {
      version: rc?.['version'],
      reason: 'Nhập nhầm',
    });
    expect(cancel.status).toBe(200);
    expect(await balance(b)).toBe(0);
  });
});
