import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client';
import { addDays, vnDay } from '../src/purchasing/purchasing-db';
import { reconcile } from '../src/inventory/reconcile';
import {
  allocate,
  type Candidate,
  fefoOrder,
  pickFefo,
  postMovements,
  type FefoRequest,
  usableFor,
} from '../src/inventory/stock-ledger';
import { type MigratedDb, startMigratedDb } from './helpers/db';

// CP06 lát 2 — chọn lô FEFO + trừ nhiều lô + lô hết hàng tự động + đối soát, trên PostgreSQL THẬT (role app_rw).
// Cổng CP06: 2 giao dịch trừ cùng lô cùng lúc không làm sai tồn; tổng phát sinh = số dư.
const id = () => randomUUID();
const hex = () => randomBytes(3).toString('hex').toUpperCase();
const today = vnDay();

const cand = (o: Partial<Candidate> & { batchId: string }): Candidate => ({
  batchCode: o.batchId,
  status: 'ACTIVE',
  expiryDate: null,
  stopSellAppDate: null,
  receivedAt: new Date('2026-12-01T00:00:00Z'),
  ripenessStage: null,
  onHandG: 0n,
  onHandUnits: 0,
  ...o,
});

describe('FEFO thuần', () => {
  it('thứ tự: đúng độ chín → hạn sớm → không hạn cuối → nhận sớm → mã', () => {
    const a = cand({ batchId: 'a', expiryDate: '2026-12-05' });
    const b = cand({ batchId: 'b', expiryDate: '2026-12-03' });
    const c = cand({ batchId: 'c' });
    const d = cand({ batchId: 'd', expiryDate: '2026-12-03', receivedAt: new Date('2026-11-30T00:00:00Z') });
    const e = cand({ batchId: 'e', expiryDate: '2026-12-09', ripenessStage: 3 });
    expect(fefoOrder([a, b, c, d, e]).map((x) => x.batchId)).toEqual(['d', 'b', 'a', 'e', 'c']);
    expect(fefoOrder([a, b, c, d, e], 3).map((x) => x.batchId)).toEqual(['e', 'd', 'b', 'a', 'c']);
  });

  it('lọc theo mục đích: quá hạn chặn bán / điều chuyển; ngừng bán app chặn app + sỉ; hủy hàng không lọc', () => {
    const expired = { status: 'ACTIVE', expiryDate: addDays(today, -1), stopSellAppDate: null };
    const stopApp = { status: 'ACTIVE', expiryDate: addDays(today, 2), stopSellAppDate: today };
    expect(usableFor(expired, 'SALE_POS', today)).toBe(false);
    expect(usableFor(expired, 'TRANSFER', today)).toBe(false);
    expect(usableFor(expired, 'SPOILAGE', today)).toBe(true);
    expect(usableFor(stopApp, 'SALE_POS', today)).toBe(true);
    expect(usableFor(stopApp, 'SALE_APP', today)).toBe(false);
    expect(usableFor(stopApp, 'SALE_WHOLESALE', today)).toBe(false);
    expect(usableFor({ ...stopApp, expiryDate: today }, 'SALE_POS', today)).toBe(true); // ngày hạn dùng còn bán
    expect(usableFor({ status: 'PENDING_COST', expiryDate: null, stopSellAppDate: null }, 'SALE_POS', today)).toBe(
      true,
    );
    expect(usableFor({ status: 'DEPLETED', expiryDate: null, stopSellAppDate: null }, 'SPOILAGE', today)).toBe(false);
  });

  it('chia: trừ nhiều lô theo thứ tự; thiếu ⇒ null, cho âm ⇒ dồn lô cuối', () => {
    const xs = [cand({ batchId: 'a', onHandG: 5000n }), cand({ batchId: 'b', onHandG: 10000n })];
    expect(allocate(xs, 6000n, 0, false)).toEqual([
      { batchId: 'a', batchCode: 'a', qtyG: 5000n, qtyUnits: 0 },
      { batchId: 'b', batchCode: 'b', qtyG: 1000n, qtyUnits: 0 },
    ]);
    expect(allocate(xs, 16000n, 0, false)).toBeNull();
    expect(allocate(xs, 16000n, 0, true)?.at(-1)).toEqual({ batchId: 'b', batchCode: 'b', qtyG: 11000n, qtyUnits: 0 });
    // hàng cân theo quả: gam và số quả chia cùng thứ tự
    const ps = [
      cand({ batchId: 'a', onHandG: 900n, onHandUnits: 3 }),
      cand({ batchId: 'b', onHandG: 3000n, onHandUnits: 10 }),
    ];
    expect(allocate(ps, 1500n, 5, false)).toEqual([
      { batchId: 'a', batchCode: 'a', qtyG: 900n, qtyUnits: 3 },
      { batchId: 'b', batchCode: 'b', qtyG: 600n, qtyUnits: 2 },
    ]);
    expect(allocate([], 1n, 0, true)).toBeNull();
  });
});

describe('sổ kho trên PostgreSQL thật', () => {
  let db: MigratedDb;
  let prisma: PrismaClient;
  let userId: string;
  let whLoc: string;
  let storeLoc: string;
  let seq = 0;

  beforeAll(async () => {
    db = await startMigratedDb();
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: db.roleUrl('app_rw'), max: 6 }) });
    userId = id();
    await db.q(`INSERT INTO core.users (id, type, email, password_hash) VALUES ($1, 'MASTER', $2, 'x')`, [
      userId,
      `m-${hex().toLowerCase()}@fruit.test`,
    ]);
    const wh = id();
    await db.q(`INSERT INTO core.warehouses (id, code, name) VALUES ($1, $2, 'Kho tổng')`, [wh, `K${hex()}`]);
    whLoc = id();
    await db.q(
      `INSERT INTO core.locations (id, warehouse_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`,
      [whLoc, wh],
    );
    const st = id();
    await db.q(`INSERT INTO core.stores (id, code, name) VALUES ($1, $2, 'Cửa hàng')`, [st, `C${hex()}`]);
    storeLoc = id();
    await db.q(`INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'SHELF', 'KE', 'Kệ')`, [
      storeLoc,
      st,
    ]);
  }, 240_000);
  afterAll(async () => {
    await prisma?.$disconnect();
    await db?.pg.stop();
  });

  const newSku = async () => {
    const cat = id();
    await db.q(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${hex()}`]);
    const prod = id();
    await db.q(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, 'Nho')`, [prod, cat]);
    const s = id();
    await db.q(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type) VALUES ($1, $2, $3, 'Nho', 'WEIGHT')`,
      [s, prod, `S-${hex()}`],
    );
    return s;
  };
  /** lô có tồn `g` gam tại `loc` (phát sinh nhập) */
  const batch = async (
    sku: string,
    g: number,
    o: { loc?: string; expiry?: string; stopApp?: string; invoice?: number | null } = {},
  ) => {
    const b = id();
    seq++;
    await db.q(
      `INSERT INTO core.inventory_batches (id, code, sku_id, received_at, qty_in_g, invoice_amount, status, expiry_date,
         stop_sell_app_date)
       VALUES ($1, $2, $3, now(), $4, $5, $6, $7, $8)`,
      [
        b,
        `B261202-${seq}`,
        sku,
        g,
        o.invoice === undefined ? 100000 : o.invoice,
        o.invoice === null ? 'PENDING_COST' : 'ACTIVE',
        o.expiry ?? null,
        o.stopApp ?? null,
      ],
    );
    await db.q(
      `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, qty_units,
         cost_amount, source_type, source_id, created_by)
       VALUES ($1, current_date, $2, $3, $4, 'PURCHASE_IN', $5, 0, $6, 'goods_receipt', $7, $8)`,
      [id(), o.loc ?? storeLoc, b, sku, g, o.invoice === null ? null : (o.invoice ?? 100000), id(), userId],
      db.roleUrl('app_rw'),
    );
    return b;
  };
  const bal = async (b: string, loc = storeLoc) =>
    Number(
      (await db.q(`SELECT on_hand_g FROM core.stock_balances WHERE batch_id = $1 AND location_id = $2`, [b, loc]))[0]?.[
        'on_hand_g'
      ] ?? 0,
    );
  const status = async (b: string) =>
    (await db.q(`SELECT status FROM core.inventory_batches WHERE id = $1`, [b]))[0]?.['status'];
  /** một lần bán: chọn lô + ghi phát sinh trong MỘT transaction; `hold` giữ khóa lô thêm một lúc */
  const sell = (r: Omit<FefoRequest, 'qtyUnits'> & { qtyUnits?: number }, hold = 0) =>
    prisma.$transaction(
      async (tx) => {
        const picks = await pickFefo(tx, { qtyUnits: 0, ...r });
        if (hold) await new Promise((ok) => setTimeout(ok, hold));
        await postMovements(
          tx,
          picks.map((p) => ({
            locationId: r.locationId,
            batchId: p.batchId,
            skuId: r.skuId,
            movementType: 'SALE_POS',
            qtyG: -p.qtyG,
            qtyUnits: -p.qtyUnits,
            costAmount: null,
            sourceType: 'test_sale',
            sourceId: id(),
            createdBy: userId,
          })),
        );
        return picks;
      },
      { timeout: 20_000 },
    );

  it('FEFO tại quầy: bỏ lô quá hạn, trừ lô hạn sớm nhất rồi lô kế; app / sỉ bỏ lô tới ngày ngừng bán app', async () => {
    const sku = await newSku();
    const expired = await batch(sku, 3000, { expiry: addDays(today, -1) });
    const a = await batch(sku, 5000, { expiry: addDays(today, 2) });
    const stopApp = await batch(sku, 4000, { expiry: addDays(today, 3), stopApp: today });
    const b = await batch(sku, 10000, { expiry: addDays(today, 5) });
    const pos = await prisma.$transaction((tx) =>
      pickFefo(tx, { locationId: storeLoc, skuId: sku, qtyG: 6000n, qtyUnits: 0, purpose: 'SALE_POS' }),
    );
    expect(pos.map((p) => [p.batchId, p.qtyG])).toEqual([
      [a, 5000n],
      [stopApp, 1000n],
    ]);
    const app = await prisma.$transaction((tx) =>
      pickFefo(tx, { locationId: storeLoc, skuId: sku, qtyG: 6000n, qtyUnits: 0, purpose: 'SALE_APP' }),
    );
    expect(app.map((p) => [p.batchId, p.qtyG])).toEqual([
      [a, 5000n],
      [b, 1000n],
    ]);
    // lô quá hạn chỉ đi đường hủy hàng
    const sp = await prisma.$transaction((tx) =>
      pickFefo(tx, { locationId: storeLoc, skuId: sku, qtyG: 1000n, qtyUnits: 0, purpose: 'SPOILAGE' }),
    );
    expect(sp[0]?.batchId).toBe(expired);
    await expect(
      prisma.$transaction((tx) =>
        pickFefo(tx, { locationId: storeLoc, skuId: sku, qtyG: 19001n, qtyUnits: 0, purpose: 'SALE_POS' }),
      ),
    ).rejects.toMatchObject({ code: 'STOCK_INSUFFICIENT' });
  });

  it('ĐỒNG THỜI: 2 giao dịch trừ cùng lô cùng lúc ⇒ tồn đúng (giao dịch sau đọc lại số dư sau khóa)', async () => {
    const sku = await newSku();
    const a = await batch(sku, 5000, { expiry: addDays(today, 2) });
    const b = await batch(sku, 10000, { expiry: addDays(today, 5) });
    const req = { locationId: storeLoc, skuId: sku, qtyG: 6000n, purpose: 'SALE_POS' as const };
    const [p1, p2] = await Promise.all([sell(req, 400), sell(req, 400)]);
    // một giao dịch lấy 5.000 lô a + 1.000 lô b; giao dịch kia chỉ còn lô b: 6.000
    const taken = [...p1, ...p2].reduce(
      (m, p) => m.set(p.batchId, (m.get(p.batchId) ?? 0n) + p.qtyG),
      new Map<string, bigint>(),
    );
    expect(taken.get(a)).toBe(5000n);
    expect(taken.get(b)).toBe(7000n);
    expect(await bal(a)).toBe(0);
    expect(await bal(b)).toBe(3000);
    expect(await status(a)).toBe('DEPLETED'); // trừ hết ⇒ lô hết hàng tự động
    expect(await status(b)).toBe('ACTIVE');
    expect((await reconcile(prisma)).ok).toBe(true);
  });

  it('ĐỒNG THỜI ở kho tổng: 2 × 6.000 gam trên tồn 10.000 ⇒ đúng một giao dịch thành công, không âm', async () => {
    const sku = await newSku();
    const w = await batch(sku, 10000, { loc: whLoc, expiry: addDays(today, 4) });
    const req = { locationId: whLoc, skuId: sku, qtyG: 6000n, purpose: 'TRANSFER' as const, allowShortfall: true };
    const rs = await Promise.allSettled([sell(req, 400), sell(req, 400)]);
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const bad = rs.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(bad.reason).toMatchObject({ code: 'STOCK_INSUFFICIENT' }); // kho tổng không cho âm dù có cờ cho âm
    expect(await bal(w, whLoc)).toBe(4000);
  });

  it('cửa hàng cho âm tạm: phần thiếu dồn lô cuối; hàng quay lại ⇒ mở lại lô; lô chờ giá mở lại về chờ giá', async () => {
    const sku = await newSku();
    const a = await batch(sku, 1000, { expiry: addDays(today, 2) });
    const p = await batch(sku, 2000, { expiry: addDays(today, 3), invoice: null });
    await sell({ locationId: storeLoc, skuId: sku, qtyG: 3500n, purpose: 'SALE_POS', allowShortfall: true });
    expect(await bal(a)).toBe(0);
    expect(await bal(p)).toBe(-500);
    expect(await status(a)).toBe('DEPLETED');
    expect(await status(p)).toBe('PENDING_COST'); // âm ⇒ không đổi trạng thái
    // trả lại hàng (phát sinh dương) ⇒ lô mở lại
    await prisma.$transaction((tx) =>
      postMovements(tx, [
        {
          locationId: storeLoc,
          batchId: a,
          skuId: sku,
          movementType: 'RETURN_IN',
          qtyG: 300n,
          qtyUnits: 0,
          costAmount: null,
          sourceType: 'test_return',
          sourceId: id(),
          createdBy: userId,
        },
      ]),
    );
    expect(await status(a)).toBe('ACTIVE');
    expect((await reconcile(prisma)).ok).toBe(true);
  });

  it('đối soát phát hiện trạng thái lô lệch tồn', async () => {
    const sku = await newSku();
    const b = await batch(sku, 1000);
    await db.q(`UPDATE core.inventory_batches SET status = 'DEPLETED' WHERE id = $1`, [b]);
    const r = await reconcile(prisma);
    expect(r.ok).toBe(false);
    expect(r.batchStatus).toContainEqual(
      expect.objectContaining({ batchId: b, status: 'DEPLETED', expected: 'ACTIVE' }),
    );
    await db.q(`UPDATE core.inventory_batches SET status = 'ACTIVE' WHERE id = $1`, [b]);
    expect((await reconcile(prisma)).ok).toBe(true);
  });
});
