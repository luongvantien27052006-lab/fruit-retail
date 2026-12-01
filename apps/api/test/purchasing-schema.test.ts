import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type MigratedDb, startMigratedDb } from './helpers/db';

// CP05 lát 1 — schema mua hàng + lõi sổ kho (0012_purchasing_ledger) trên PostgreSQL THẬT, chạy bằng role app_rw.
// Cổng: UPDATE / DELETE sổ kho bị chặn; kho tổng không âm; bút toán đảo đúng; chứng từ khác phiếu tạm không sửa được.
const id = () => randomUUID();
const hex = () => randomBytes(3).toString('hex').toUpperCase();
type Q = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

describe('0012_purchasing_ledger', () => {
  let db: MigratedDb;
  let app: Q;
  let userId: string;
  let supplierId: string;
  let whLoc: string; // vị trí kho tổng
  let storeLoc: string; // vị trí cửa hàng
  let skuId: string;
  let otherSku: string;

  beforeAll(async () => {
    db = await startMigratedDb();
    app = (sql, params = []) => db.q(sql, params, db.roleUrl('app_rw'));
    userId = id();
    await db.q(`INSERT INTO core.users (id, type, email, password_hash) VALUES ($1, 'MASTER', $2, 'x')`, [
      userId,
      `m-${hex().toLowerCase()}@fruit.test`,
    ]);
    supplierId = id();
    await app(`INSERT INTO core.suppliers (id, code, name, type) VALUES ($1, $2, 'Vườn', 'FARM')`, [
      supplierId,
      `N${hex()}`,
    ]);
    const wh = id();
    await app(`INSERT INTO core.warehouses (id, code, name) VALUES ($1, $2, 'Kho tổng')`, [wh, `K${hex()}`]);
    whLoc = id();
    await app(
      `INSERT INTO core.locations (id, warehouse_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`,
      [whLoc, wh],
    );
    const st = id();
    await app(`INSERT INTO core.stores (id, code, name) VALUES ($1, $2, 'Cửa hàng')`, [st, `C${hex()}`]);
    storeLoc = id();
    await app(`INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'SHELF', 'KE', 'Kệ')`, [
      storeLoc,
      st,
    ]);
    const cat = id();
    await app(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${hex()}`]);
    const prod = id();
    await app(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, 'Nho')`, [prod, cat]);
    skuId = id();
    otherSku = id();
    for (const s of [skuId, otherSku])
      await app(
        `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type) VALUES ($1, $2, $3, 'Nho', 'WEIGHT')`,
        [s, prod, `S-${hex()}`],
      );
  }, 240_000);
  afterAll(async () => {
    await db?.pg.stop();
  });

  /** một transaction của app_rw (constraint trigger hoãn kiểm lúc COMMIT) */
  const tx = async <T>(fn: (q: Q) => Promise<T>): Promise<T> => {
    const c = new Client({ connectionString: db.roleUrl('app_rw') });
    await c.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(async (sql, params = []) => (await c.query(sql, params)).rows);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      await c.end();
    }
  };
  let seq = 0;
  const batch = async (sku = skuId) => {
    const b = id();
    seq++;
    await app(
      `INSERT INTO core.inventory_batches (id, code, sku_id, supplier_id, received_at, qty_in_g, invoice_amount)
       VALUES ($1, $2, $3, $4, now(), 14620, 1000000)`,
      [b, `B261201-${seq}`, sku, supplierId],
    );
    return b;
  };
  const move = (
    q: Q,
    m: {
      batch: string;
      loc?: string;
      type?: string;
      g: number;
      units?: number;
      cost?: number | null;
      rev?: string;
      src?: string;
      line?: string;
      sku?: string;
    },
  ) => {
    const mid = id();
    return q(
      `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, qty_units,
         cost_amount, source_type, source_id, source_line_id, reversal_of_id, created_by)
       VALUES ($1, current_date, $2, $3, $4, $5, $6, $7, $8, 'goods_receipt', $9, $10, $11, $12) RETURNING id`,
      [
        mid,
        m.loc ?? whLoc,
        m.batch,
        m.sku ?? skuId,
        m.type ?? 'PURCHASE_IN',
        m.g,
        m.units ?? 0,
        m.cost === undefined ? 1000000 : m.cost,
        m.src ?? id(),
        m.line ?? null,
        m.rev ?? null,
      ].concat([userId]) as unknown[],
    ).then((r) => r[0]?.['id'] as string);
  };
  const bal = async (b: string, loc = whLoc) =>
    (
      await app(
        `SELECT on_hand_g::int AS g, on_hand_units AS u FROM core.stock_balances WHERE batch_id = $1 AND location_id = $2`,
        [b, loc],
      )
    )[0];

  it('nhận hàng ⇒ số dư cùng transaction (T27: +14.620 gam); bút toán đảo đúng ⇒ về 0', async () => {
    const b = await batch();
    const src = id();
    const m1 = await move(app, { batch: b, g: 14620, src });
    expect(await bal(b)).toEqual({ g: 14620, u: 0 });
    await move(app, { batch: b, g: -14620, cost: -1000000, rev: m1, src });
    expect(await bal(b)).toEqual({ g: 0, u: 0 });
    // đảo lần hai / đảo bút toán đảo ⇒ bị chặn
    await expect(move(app, { batch: b, g: -14620, cost: -1000000, rev: m1, src })).rejects.toThrow();
  });

  it('sổ kho chỉ thêm: UPDATE / DELETE / TRUNCATE bị chặn (cả chủ sở hữu); app_rw không ghi thẳng số dư', async () => {
    const b = await batch();
    const m = await move(app, { batch: b, g: 1000 });
    await expect(app(`UPDATE core.stock_movements SET qty_g = 1 WHERE id = $1`, [m])).rejects.toThrow(
      /permission denied/,
    );
    await expect(db.q(`UPDATE core.stock_movements SET qty_g = 1 WHERE id = $1`, [m])).rejects.toThrow();
    await expect(db.q(`DELETE FROM core.stock_movements WHERE id = $1`, [m])).rejects.toThrow();
    await expect(db.q(`TRUNCATE core.stock_movements CASCADE`)).rejects.toThrow();
    await expect(app(`UPDATE core.stock_balances SET on_hand_g = 999999 WHERE batch_id = $1`, [b])).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      app(`INSERT INTO core.stock_balances (location_id, batch_id, sku_id, on_hand_g) VALUES ($1, $2, $3, 5)`, [
        storeLoc,
        b,
        skuId,
      ]),
    ).rejects.toThrow(/permission denied/);
  });

  it('bút toán đảo phải khớp bản gốc (lượng, tiền, vị trí, nguồn)', async () => {
    const b = await batch();
    const src = id();
    const m = await move(app, { batch: b, g: 500, src });
    await expect(move(app, { batch: b, g: -400, cost: -1000000, rev: m, src })).rejects.toThrow(/không khớp/);
    await expect(move(app, { batch: b, g: -500, cost: -1, rev: m, src })).rejects.toThrow(/không khớp/);
    await expect(move(app, { batch: b, g: -500, cost: -1000000, rev: m })).rejects.toThrow(/không khớp/);
    await expect(move(app, { batch: b, loc: storeLoc, g: -500, cost: -1000000, rev: m, src })).rejects.toThrow(
      /không khớp/,
    );
  });

  it('dấu theo loại; COST_ADJUST chỉ tiền; mặt hàng phải khớp lô; một dòng nguồn chỉ ghi một lần', async () => {
    const b = await batch();
    await expect(move(app, { batch: b, g: -5 })).rejects.toThrow(/stock_movements_sign/);
    await expect(move(app, { batch: b, type: 'PURCHASE_RETURN', g: 5 })).rejects.toThrow(/stock_movements_sign/);
    await expect(move(app, { batch: b, type: 'COST_ADJUST', g: 5 })).rejects.toThrow(/stock_movements_sign/);
    await expect(move(app, { batch: b, type: 'COST_ADJUST', g: 0, cost: null })).rejects.toThrow(
      /stock_movements_sign/,
    );
    await move(app, { batch: b, type: 'COST_ADJUST', g: 0, cost: 2500 });
    await expect(move(app, { batch: b, g: 5, sku: otherSku })).rejects.toThrow(/không khớp lô/);
    const src = id();
    const line = id();
    await move(app, { batch: b, g: 5, src, line });
    await expect(move(app, { batch: b, g: 5, src, line })).rejects.toThrow(/stock_movements_source_once/);
  });

  it('kho tổng không âm; cửa hàng được âm tạm (§5.1)', async () => {
    const b = await batch();
    await move(app, { batch: b, g: 1000 });
    await expect(move(app, { batch: b, type: 'PURCHASE_RETURN', g: -1001, cost: -1 })).rejects.toThrow(/không được âm/);
    await move(app, { batch: b, type: 'PURCHASE_RETURN', g: -1000, cost: -1 });
    expect(await bal(b)).toEqual({ g: 0, u: 0 });
    await move(app, { batch: b, loc: storeLoc, type: 'SALE_POS', g: -300, cost: -1 });
    expect(await bal(b, storeLoc)).toEqual({ g: -300, u: 0 });
  });

  const receipt = async (q: Q = app) => {
    const r = id();
    await q(
      `INSERT INTO core.goods_receipts (id, code, supplier_id, location_id, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [r, `PN261201-${++seq}`, supplierId, whLoc, userId],
    );
    return r;
  };
  const line = (r: string, extra: Record<string, unknown> = {}) => {
    const cols = {
      id: id(),
      receipt_id: r,
      line_no: 1,
      sku_id: skuId,
      containers: 3,
      container_tare_g: 200,
      gross_g: 15220,
      net_g: 14620,
      ...extra,
    };
    const k = Object.keys(cols);
    return app(
      `INSERT INTO core.goods_receipt_lines (${k.join(', ')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(cols),
    );
  };

  it('dòng nhận: tịnh = cả bì − số thùng × bì; loại ra ≤ tịnh; giá một kiểu', async () => {
    const r = await receipt();
    await line(r);
    await expect(line(r, { line_no: 2, net_g: 15000 })).rejects.toThrow(/goods_receipt_lines_weights/);
    await expect(line(r, { line_no: 3, rejected_g: 20000, qc_result: 'PARTIAL' })).rejects.toThrow(
      /goods_receipt_lines_reject/,
    );
    await expect(line(r, { line_no: 4, invoice_price_per_kg: 50000, invoice_price_per_unit: 1000 })).rejects.toThrow(
      /goods_receipt_lines_price/,
    );
    await expect(line(r, { line_no: 5, qc_result: 'PASS', rejected_g: 100 })).rejects.toThrow(/goods_receipt_lines_qc/);
  });

  it('vòng đời chứng từ: phiếu tạm sửa / xóa được; đã hoàn thành chỉ hủy (có lý do), không sửa, không thêm dòng; hủy là cuối', async () => {
    const r = await receipt();
    await line(r);
    await app(`UPDATE core.goods_receipts SET note = 'sửa nháp' WHERE id = $1`, [r]);
    await expect(
      app(
        `UPDATE core.goods_receipts SET status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'abc' WHERE id = $1`,
        [r, userId],
      ),
    ).rejects.toThrow(/phiếu tạm thì xóa/);
    await app(`UPDATE core.goods_receipts SET status = 'COMPLETED', completed_by = $2 WHERE id = $1`, [r, userId]);
    await expect(app(`UPDATE core.goods_receipts SET note = 'sửa' WHERE id = $1`, [r])).rejects.toThrow(
      /chỉ có thể hủy/,
    );
    await expect(line(r, { line_no: 2 })).rejects.toThrow(/không còn là phiếu tạm/);
    await expect(app(`UPDATE core.goods_receipt_lines SET gross_g = 15220 WHERE receipt_id = $1`, [r])).rejects.toThrow(
      /không còn là phiếu tạm/,
    );
    await expect(app(`DELETE FROM core.goods_receipts WHERE id = $1`, [r])).rejects.toThrow(/chỉ xóa được phiếu tạm/);
    await expect(
      app(
        `UPDATE core.goods_receipts SET status = 'CANCELLED', cancelled_by = $2, cancel_reason = NULL WHERE id = $1`,
        [r, userId],
      ),
    ).rejects.toThrow(/goods_receipts_lifecycle/);
    await expect(
      app(
        `UPDATE core.goods_receipts SET status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'Nhập nhầm', note = 'x' WHERE id = $1`,
        [r, userId],
      ),
    ).rejects.toThrow(/không sửa được/);
    await app(
      `UPDATE core.goods_receipts SET status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'Nhập nhầm' WHERE id = $1`,
      [r, userId],
    );
    await expect(app(`UPDATE core.goods_receipts SET status = 'COMPLETED' WHERE id = $1`, [r])).rejects.toThrow(
      /đã hủy/,
    );
    // phiếu tạm xóa được, kéo theo dòng
    const r2 = await receipt();
    await line(r2);
    await app(`DELETE FROM core.goods_receipts WHERE id = $1`, [r2]);
    expect(await app(`SELECT 1 FROM core.goods_receipt_lines WHERE receipt_id = $1`, [r2])).toHaveLength(0);
    await expect(
      app(
        `INSERT INTO core.goods_receipts (id, code, supplier_id, location_id, created_by, status) VALUES ($1, $2, $3, $4, $5, 'COMPLETED')`,
        [id(), `PN261201-${++seq}`, supplierId, whLoc, userId],
      ),
    ).rejects.toThrow();
  });

  it('chi phí nhập: tổng phần phân bổ phải đúng số tiền khoản và khớp chi phí của lô (kiểm lúc COMMIT); phân bổ không sửa / xóa', async () => {
    const r = await receipt();
    const b1 = await batch();
    const b2 = await batch();
    const e = id();
    const ok = await tx(async (q) => {
      await q(
        `INSERT INTO core.landed_cost_entries (id, receipt_id, type_code, amount, method, payer, created_by)
               VALUES ($1, $2, 'XE_LANH', 500000, 'NET_WEIGHT', 'OTHER', $3)`,
        [e, r, userId],
      );
      await q(
        `INSERT INTO core.landed_cost_allocations (entry_id, batch_id, amount) VALUES ($1, $2, 300000), ($1, $3, 200000)`,
        [e, b1, b2],
      );
      await q(`UPDATE core.inventory_batches SET landed_extra_amount = 300000 WHERE id = $1`, [b1]);
      await q(`UPDATE core.inventory_batches SET landed_extra_amount = 200000 WHERE id = $1`, [b2]);
      await q(`UPDATE core.landed_cost_entries SET allocated_at = now() WHERE id = $1`, [e]);
      return true;
    });
    expect(ok).toBe(true);
    // lệch tổng ⇒ rollback lúc COMMIT
    const e2 = id();
    await expect(
      tx(async (q) => {
        await q(
          `INSERT INTO core.landed_cost_entries (id, receipt_id, type_code, amount, method, payer, created_by)
                 VALUES ($1, $2, 'BOC_XEP', 100000, 'EQUAL', 'OTHER', $3)`,
          [e2, r, userId],
        );
        await q(`INSERT INTO core.landed_cost_allocations (entry_id, batch_id, amount) VALUES ($1, $2, 99999)`, [
          e2,
          b1,
        ]);
        await q(`UPDATE core.inventory_batches SET landed_extra_amount = landed_extra_amount + 99999 WHERE id = $1`, [
          b1,
        ]);
        await q(`UPDATE core.landed_cost_entries SET allocated_at = now() WHERE id = $1`, [e2]);
      }),
    ).rejects.toThrow(/tổng phân bổ/);
    // chi phí lô lệch tổng phân bổ ⇒ rollback
    const e3 = id();
    await expect(
      tx(async (q) => {
        await q(
          `INSERT INTO core.landed_cost_entries (id, receipt_id, type_code, amount, method, payer, created_by)
                 VALUES ($1, $2, 'PHI_CHO', 1000, 'EQUAL', 'OTHER', $3)`,
          [e3, r, userId],
        );
        await q(`INSERT INTO core.landed_cost_allocations (entry_id, batch_id, amount) VALUES ($1, $2, 1000)`, [
          e3,
          b2,
        ]);
        await q(`UPDATE core.landed_cost_entries SET allocated_at = now() WHERE id = $1`, [e3]);
      }),
    ).rejects.toThrow(/lệch tổng phân bổ/);
    await expect(db.q(`UPDATE core.landed_cost_allocations SET amount = 1 WHERE entry_id = $1`, [e])).rejects.toThrow();
    await expect(app(`DELETE FROM core.landed_cost_entries WHERE id = $1`, [e])).rejects.toThrow(
      /permission denied|không xóa/,
    );
  });

  it('mã chứng từ / lô đúng mẫu; mốc ngày lô không vượt hạn dùng', async () => {
    await expect(
      app(
        `INSERT INTO core.goods_receipts (id, code, supplier_id, location_id, created_by) VALUES ($1, 'PN-1', $2, $3, $4)`,
        [id(), supplierId, whLoc, userId],
      ),
    ).rejects.toThrow(/goods_receipts_code/);
    await expect(
      app(
        `INSERT INTO core.inventory_batches (id, code, sku_id, received_at, qty_in_g, expiry_date, alert_date)
         VALUES ($1, 'B261201-999', $2, now(), 10, '2026-12-05', '2026-12-09')`,
        [id(), skuId],
      ),
    ).rejects.toThrow(/inventory_batches_dates/);
  });
});
