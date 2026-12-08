import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client';
import { addDays, vnDay } from '../src/common/stock-db';
import { runReconcile } from '../src/infra/stock-reconcile-run';
import { reconcile } from '../src/inventory/reconcile';
import {
  allocate,
  type Candidate,
  fefoOrder,
  pickFefo,
  pickFefoMany,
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

  it('chia theo gam / đơn vị: trừ nhiều lô theo thứ tự; thiếu ⇒ null, cho âm ⇒ dồn lô nhận phần thiếu', () => {
    const xs = [cand({ batchId: 'a', onHandG: 5000n }), cand({ batchId: 'b', onHandG: 10000n })];
    expect(allocate(xs, 6000n, 0, 'GRAM')).toEqual([
      { batchId: 'a', batchCode: 'a', qtyG: 5000n, qtyUnits: 0 },
      { batchId: 'b', batchCode: 'b', qtyG: 1000n, qtyUnits: 0 },
    ]);
    expect(allocate(xs, 16000n, 0, 'GRAM')).toBeNull();
    expect(allocate(xs, 16000n, 0, 'GRAM', xs[1])?.at(-1)).toEqual({
      batchId: 'b',
      batchCode: 'b',
      qtyG: 11000n,
      qtyUnits: 0,
    });
    // không còn lô nào có tồn ⇒ dồn hết vào lô chỉ định (hàng đã bán thật)
    expect(allocate([], 700n, 0, 'GRAM', { batchId: 'z', batchCode: 'z' })).toEqual([
      { batchId: 'z', batchCode: 'z', qtyG: 700n, qtyUnits: 0 },
    ]);
    expect(allocate([], 1n, 0, 'GRAM')).toBeNull();
    const cs = [cand({ batchId: 'a', onHandUnits: 2 }), cand({ batchId: 'b', onHandUnits: 5 })];
    expect(allocate(cs, 0n, 4, 'COUNT')).toEqual([
      { batchId: 'a', batchCode: 'a', qtyG: 0n, qtyUnits: 2 },
      { batchId: 'b', batchCode: 'b', qtyG: 0n, qtyUnits: 2 },
    ]);
  });

  it('hàng cân theo quả: số quả là chiều chính, gam đi cùng lô; lô hết quả lấy hết gam; tổng gam = khối lượng cân', () => {
    const ps = [
      cand({ batchId: 'a', onHandG: 900n, onHandUnits: 3 }),
      cand({ batchId: 'b', onHandG: 3000n, onHandUnits: 10 }),
    ];
    // 1.000 gam / 2 quả: 2 quả ở lô a, lô a chỉ có 900 gam ⇒ 100 gam còn lại lấy thêm ở lô b (chỉ gam) — không từ chối
    expect(allocate(ps, 1000n, 2, 'PIECE')).toEqual([
      { batchId: 'a', batchCode: 'a', qtyG: 900n, qtyUnits: 2 },
      { batchId: 'b', batchCode: 'b', qtyG: 100n, qtyUnits: 0 },
    ]);
    // review lần 2: lô "còn quả hết gam" đứng đầu FEFO không chặn đơn hợp lệ
    const drift = [
      cand({ batchId: 'a', onHandG: 0n, onHandUnits: 1 }),
      cand({ batchId: 'b', onHandG: 3000n, onHandUnits: 10 }),
    ];
    expect(allocate(drift, 300n, 1, 'PIECE')).toEqual([{ batchId: 'b', batchCode: 'b', qtyG: 300n, qtyUnits: 1 }]);
    // tổng gam thật sự thiếu ⇒ null; cho âm ⇒ dồn vào lô nhận phần thiếu
    expect(allocate(ps, 4000n, 2, 'PIECE')).toBeNull();
    expect(allocate(ps, 4000n, 2, 'PIECE', ps[1])).toEqual([
      { batchId: 'a', batchCode: 'a', qtyG: 900n, qtyUnits: 2 },
      { batchId: 'b', batchCode: 'b', qtyG: 3100n, qtyUnits: 0 },
    ]);
    // hàng cân theo quả bán theo gam: lô hết gam lấy luôn số quả còn lại
    expect(allocate(ps, 1000n, 0, 'GRAM_PIECES')).toEqual([
      { batchId: 'a', batchCode: 'a', qtyG: 900n, qtyUnits: 3 },
      { batchId: 'b', batchCode: 'b', qtyG: 100n, qtyUnits: 0 },
    ]);
    // 2 quả 580 gam: đúng lô a, không lô nào bị "quả không gam" hay "gam không quả"
    expect(allocate(ps, 580n, 2, 'PIECE')).toEqual([{ batchId: 'a', batchCode: 'a', qtyG: 580n, qtyUnits: 2 }]);
    // 5 quả 1.500 gam: lô a hết quả ⇒ lấy hết 900 gam; lô b 2 quả lấy phần còn lại 600 gam
    expect(allocate(ps, 1500n, 5, 'PIECE')).toEqual([
      { batchId: 'a', batchCode: 'a', qtyG: 900n, qtyUnits: 3 },
      { batchId: 'b', batchCode: 'b', qtyG: 600n, qtyUnits: 2 },
    ]);
    const qs = [
      cand({ batchId: 'a', onHandG: 2000n, onHandUnits: 10 }),
      cand({ batchId: 'b', onHandG: 3000n, onHandUnits: 10 }),
    ];
    // 12 quả 2.400 gam: lô a hết quả ⇒ lấy hết 2.000 gam; lô b 2 quả ⇒ 400 gam
    expect(allocate(qs, 2400n, 12, 'PIECE')).toEqual([
      { batchId: 'a', batchCode: 'a', qtyG: 2000n, qtyUnits: 10 },
      { batchId: 'b', batchCode: 'b', qtyG: 400n, qtyUnits: 2 },
    ]);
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

  const newSku = async (type = 'WEIGHT') => {
    const cat = id();
    await db.q(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${hex()}`]);
    const prod = id();
    await db.q(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, 'Nho')`, [prod, cat]);
    const s = id();
    await db.q(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type) VALUES ($1, $2, $3, 'Nho', $4)`,
      [s, prod, `S-${hex()}`, type],
    );
    return s;
  };
  /** lô có tồn `g` gam tại `loc` (phát sinh nhập) */
  const batch = async (
    sku: string,
    g: number,
    o: { loc?: string; expiry?: string; stopApp?: string; invoice?: number | null; units?: number } = {},
  ) => {
    const b = id();
    seq++;
    await db.q(
      `INSERT INTO core.inventory_batches (id, code, sku_id, received_at, qty_in_g, qty_in_units, invoice_amount, status, expiry_date,
         stop_sell_app_date)
       VALUES ($1, $2, $3, now(), $4, $9, $5, $6, $7, $8)`,
      [
        b,
        `B261202-${seq}`,
        sku,
        g,
        o.invoice === undefined ? 100000 : o.invoice,
        o.invoice === null ? 'PENDING_COST' : 'ACTIVE',
        o.expiry ?? null,
        o.stopApp ?? null,
        o.units ?? 0,
      ],
    );
    await db.q(
      `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, qty_units,
         cost_amount, source_type, source_id, created_by)
       VALUES ($1, current_date, $2, $3, $4, 'PURCHASE_IN', $5, $6, $7, 'goods_receipt', $8, $9)`,
      [
        id(),
        o.loc ?? storeLoc,
        b,
        sku,
        g,
        o.units ?? 0,
        o.invoice === null ? null : (o.invoice ?? 100000),
        id(),
        userId,
      ],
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
  const sell = (r: Omit<FefoRequest, 'qtyUnits'> & { qtyUnits?: number }, hold = 0, onPicked?: () => void) =>
    prisma.$transaction(
      async (tx) => {
        const picks = await pickFefo(tx, { qtyUnits: 0, ...r });
        onPicked?.();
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
    // giao dịch 2 bắt đầu khi giao dịch 1 ĐANG GIỮ khóa lô (đã chọn, chưa ghi) ⇒ chắc chắn chồng nhau; giao dịch 2 phải chờ
    // tới khi giao dịch 1 commit rồi mới chọn xong
    let picked1!: () => void;
    const gate = new Promise<void>((ok) => (picked1 = ok));
    let picked2 = 0;
    const t1 = sell(req, 600, () => picked1());
    await gate;
    const gateAt = Date.now();
    const t2 = sell(req, 0, () => (picked2 = Date.now()));
    const [p1, p2] = await Promise.all([t1, t2]);
    expect(picked2 - gateAt).toBeGreaterThanOrEqual(500); // chờ khóa lô (giữ 600 ms), không đọc số dư cũ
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
    // lỗi đến từ bước chọn lô (đọc lại số dư sau khóa), không phải trigger chặn âm — kho tổng bỏ qua cờ cho âm
    expect(bad.reason).toMatchObject({
      code: 'STOCK_INSUFFICIENT',
      message: expect.stringMatching(/Không đủ hàng dùng được/),
    });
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

  it('nhiều mặt hàng một chứng từ: A→B gặp B→A cùng lúc ⇒ không kẹt khóa (khóa hợp các lô một lần)', async () => {
    const skuA = await newSku();
    const skuB = await newSku();
    const a = await batch(skuA, 10000, { loc: whLoc });
    const b = await batch(skuB, 10000, { loc: whLoc });
    const line = (sku: string) => ({
      locationId: whLoc,
      skuId: sku,
      qtyG: 1000n,
      qtyUnits: 0,
      purpose: 'TRANSFER' as const,
    });
    const run = (order: string[]) =>
      prisma.$transaction(
        async (tx) => {
          const picks = await pickFefoMany(tx, order.map(line));
          await new Promise((ok) => setTimeout(ok, 300));
          await postMovements(
            tx,
            picks.flatMap((ps, i) =>
              ps.map((p) => ({
                locationId: whLoc,
                batchId: p.batchId,
                skuId: order[i] as string,
                movementType: 'TRANSFER_OUT' as const,
                qtyG: -p.qtyG,
                qtyUnits: 0,
                costAmount: null,
                sourceType: 'test_transfer',
                sourceId: id(),
                createdBy: userId,
              })),
            ),
          );
        },
        { timeout: 20_000 },
      );
    await Promise.all([run([skuA, skuB]), run([skuB, skuA])]);
    expect(await bal(a, whLoc)).toBe(8000);
    expect(await bal(b, whLoc)).toBe(8000);
  });

  it('cửa hàng cho âm tạm khi KHÔNG còn lô nào có tồn ⇒ vẫn ghi được (đồng bộ bán offline)', async () => {
    const sku = await newSku();
    const a = await batch(sku, 1000, { expiry: addDays(today, 2) });
    await sell({ locationId: storeLoc, skuId: sku, qtyG: 1000n, purpose: 'SALE_POS' });
    expect(await status(a)).toBe('DEPLETED');
    // không cờ cho âm ⇒ thiếu hàng
    await expect(sell({ locationId: storeLoc, skuId: sku, qtyG: 400n, purpose: 'SALE_POS' })).rejects.toMatchObject({
      code: 'STOCK_INSUFFICIENT',
    });
    const ps = await sell({ locationId: storeLoc, skuId: sku, qtyG: 400n, purpose: 'SALE_POS', allowShortfall: true });
    expect(ps).toEqual([expect.objectContaining({ batchId: a, qtyG: 400n })]);
    expect(await bal(a)).toBe(-400);
    // mặt hàng chưa từng có số dư ở cửa hàng ⇒ lô nhận gần nhất của mặt hàng
    const sku2 = await newSku();
    const w = await batch(sku2, 5000, { loc: whLoc });
    const ps2 = await sell({
      locationId: storeLoc,
      skuId: sku2,
      qtyG: 250n,
      purpose: 'SALE_POS',
      allowShortfall: true,
    });
    expect(ps2).toEqual([expect.objectContaining({ batchId: w, qtyG: 250n })]);
    expect(await bal(w)).toBe(-250);
    expect(await status(w)).toBe('ACTIVE'); // kho tổng còn 5.000 (+5.000 / −250 ⇒ còn tồn dương)
    expect((await reconcile(prisma)).ok).toBe(true);
  });

  it('hàng đếm / hàng cân theo quả trên cơ sở dữ liệu thật; sai chiều số lượng ⇒ yêu cầu không hợp lệ', async () => {
    const count = await newSku('PIECE_FIXED');
    const c1 = await batch(count, 0, { units: 2, expiry: addDays(today, 2) });
    const c2 = await batch(count, 0, { units: 5, expiry: addDays(today, 4) });
    const pc = await sell({ locationId: storeLoc, skuId: count, qtyG: 0n, qtyUnits: 4, purpose: 'SALE_POS' });
    expect(pc.map((p) => [p.batchId, p.qtyUnits])).toEqual([
      [c1, 2],
      [c2, 2],
    ]);
    expect(await status(c1)).toBe('DEPLETED');
    await expect(
      sell({ locationId: storeLoc, skuId: count, qtyG: 100n, qtyUnits: 1, purpose: 'SALE_POS' }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    const weight = await newSku();
    await batch(weight, 1000);
    await expect(
      sell({ locationId: storeLoc, skuId: weight, qtyG: 100n, qtyUnits: 1, purpose: 'SALE_POS' }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      sell({ locationId: storeLoc, skuId: weight, qtyG: 100n, qtyUnits: 1.5, purpose: 'SALE_POS' }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    const piece = await newSku('PIECE_BY_WEIGHT');
    const q1 = await batch(piece, 900, { units: 3, expiry: addDays(today, 2) });
    const q2 = await batch(piece, 3000, { units: 10, expiry: addDays(today, 4) });
    const pp = await sell({ locationId: storeLoc, skuId: piece, qtyG: 1500n, qtyUnits: 5, purpose: 'SALE_POS' });
    expect(pp.map((p) => [p.batchId, p.qtyG, p.qtyUnits])).toEqual([
      [q1, 900n, 3],
      [q2, 600n, 2],
    ]);
    expect(await status(q1)).toBe('DEPLETED'); // hết cả gam lẫn quả — không còn "quả không gam"
    expect((await reconcile(prisma)).ok).toBe(true);
    // số liệu trôi: lô còn quả hết gam đứng đầu FEFO ⇒ đơn hợp lệ vẫn bán được ở lô sau; đối soát cảnh báo để kiểm kê
    const piece2 = await newSku('PIECE_BY_WEIGHT');
    const d1 = await batch(piece2, 900, { units: 3, expiry: addDays(today, 1) });
    const d2 = await batch(piece2, 3000, { units: 10, expiry: addDays(today, 4) });
    await sell({ locationId: storeLoc, skuId: piece2, qtyG: 900n, qtyUnits: 2, purpose: 'SALE_POS' });
    const after = await sell({ locationId: storeLoc, skuId: piece2, qtyG: 300n, qtyUnits: 1, purpose: 'SALE_POS' });
    expect(after.map((p) => [p.batchId, p.qtyG, p.qtyUnits])).toEqual([[d2, 300n, 1]]);
    const rep = await reconcile(prisma);
    expect(rep.ok).toBe(true);
    expect(rep.pieceDrift).toContainEqual(expect.objectContaining({ batchId: d1, onHandG: '0', onHandUnits: '1' }));
    // bán theo gam: lô hết gam lấy luôn số quả ⇒ về hết hàng
    const piece3 = await newSku('PIECE_BY_WEIGHT');
    const e1 = await batch(piece3, 900, { units: 3, expiry: addDays(today, 1) });
    await sell({ locationId: storeLoc, skuId: piece3, qtyG: 900n, purpose: 'SALE_POS' });
    expect(await status(e1)).toBe('DEPLETED');
  });

  it('lô ở hai vị trí +500 / −500 ⇒ tổng 0 nhưng còn tồn dương ⇒ không hết hàng', async () => {
    const sku = await newSku();
    const w = await batch(sku, 500, { loc: whLoc });
    await sell({ locationId: storeLoc, skuId: sku, qtyG: 500n, purpose: 'SALE_POS', allowShortfall: true });
    expect(await bal(w)).toBe(-500);
    expect(await status(w)).toBe('ACTIVE');
    expect((await reconcile(prisma)).ok).toBe(true);
  });

  it('đối soát phát hiện trạng thái lô lệch tồn', async () => {
    const sku = await newSku();
    const b = await batch(sku, 1000);
    await db.q(`UPDATE core.inventory_batches SET status = 'DEPLETED' WHERE id = $1`, [b]);
    const r = await reconcile(prisma);
    expect(r.ok).toBe(false);
    // lệnh đối soát thật (thân lệnh `pnpm --filter @fruit/api reconcile`) dưới role app_rw: lệch ⇒ mã 1 + chi tiết
    const lines: string[] = [];
    expect(await runReconcile(db.roleUrl('app_rw'), (x) => lines.push(x), (x) => lines.push(x))).toBe(1);
    expect(lines.join(' ')).toContain(b);
    expect(lines.at(-1)).toContain('Sổ kho LỆCH');
    expect(await runReconcile(undefined, () => undefined, (x) => lines.push(x))).toBe(2);
    expect(await runReconcile('postgresql://x:y@127.0.0.1:1/none', () => undefined, (x) => lines.push(x))).toBe(2);
    expect(r.batchStatus).toContainEqual(
      expect.objectContaining({ batchId: b, status: 'DEPLETED', expected: 'ACTIVE' }),
    );
    await db.q(`UPDATE core.inventory_batches SET status = 'ACTIVE' WHERE id = $1`, [b]);
    expect((await reconcile(prisma)).ok).toBe(true);
    const ok: string[] = [];
    expect(await runReconcile(db.roleUrl('app_rw'), (x) => ok.push(x))).toBe(0);
    expect(ok.at(-1)).toContain('Sổ kho khớp');
    // cách lệnh đối soát chạy: một transaction REPEATABLE READ chỉ đọc
    const ro = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return reconcile(tx);
      },
      { isolationLevel: 'RepeatableRead' },
    );
    expect(ro).toMatchObject({ ok: true, truncated: false, ledger: [], batchStatus: [] });
  });
});
