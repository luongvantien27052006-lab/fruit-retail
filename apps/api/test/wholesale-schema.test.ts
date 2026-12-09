import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type MigratedDb, startMigratedDb } from './helpers/db';

// CP16 lát 1 — schema bán sỉ (0018_wholesale) trên PostgreSQL THẬT, chạy bằng role app_rw.
// Cổng: vòng đời đơn theo wholesale_order.json (tiền thực theo cân chốt lúc soạn xong — T14), sổ công nợ chỉ thêm,
// số dư = Σ sổ, phân bổ thu tự động (cọc, đầu kỳ, theo ngày giao), đối soát công nợ rỗng.
const id = () => randomUUID();
const hex = () => randomBytes(3).toString('hex').toUpperCase();
type Q = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

describe('0018_wholesale', () => {
  let db: MigratedDb;
  let app: Q;
  let userId: string;
  let whLoc: string;
  let orange: string;
  let boxSku: string;
  let seq = 0;

  beforeAll(async () => {
    db = await startMigratedDb();
    app = (sql, params = []) => db.q(sql, params, db.roleUrl('app_rw'));
    userId = id();
    await db.q(`INSERT INTO core.users (id, type, email, password_hash) VALUES ($1, 'MASTER', $2, 'x')`, [
      userId,
      `m-${hex().toLowerCase()}@fruit.test`,
    ]);
    const wh = id();
    await app(`INSERT INTO core.warehouses (id, code, name) VALUES ($1, $2, 'Kho tổng')`, [wh, `K${hex()}`]);
    whLoc = id();
    await app(
      `INSERT INTO core.locations (id, warehouse_id, type, code, name) VALUES ($1, $2, 'STORAGE', 'KHO', 'Kho')`,
      [whLoc, wh],
    );
    const cat = id();
    await app(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${hex()}`]);
    const prod = id();
    await app(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, 'Cam')`, [prod, cat]);
    orange = id();
    boxSku = id();
    await app(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type) VALUES ($1, $2, $3, 'Cam', 'WEIGHT')`,
      [orange, prod, `S-${hex()}`],
    );
    await app(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type) VALUES ($1, $2, $3, 'Cam quả', 'PIECE_FIXED')`,
      [boxSku, prod, `S-${hex()}`],
    );
  }, 240_000);
  afterAll(async () => {
    await db?.pg.stop();
  });

  const customer = async (o: { terms?: number } = {}) => {
    const c = id();
    seq++;
    await app(
      `INSERT INTO core.wholesale_customers (id, code, name, payment_terms_days, created_by) VALUES ($1, $2, 'Nhà hàng A', $3, $4)`,
      [c, `KS${seq}`, o.terms ?? 7, userId],
    );
    return c;
  };
  const order = async (c: string, o: { g?: number; price?: number } = {}) => {
    const w = id();
    seq++;
    await app(
      `INSERT INTO core.wholesale_orders (id, code, customer_id, location_id, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [w, `DS261209-${seq}`, c, whLoc, userId],
    );
    const l = id();
    await app(
      `INSERT INTO core.wholesale_order_lines (id, order_id, line_no, sku_id, ordered_g, price_per_kg, list_price)
       VALUES ($1, $2, 1, $3, $4, $5, $5)`,
      [l, w, orange, o.g ?? 20000, o.price ?? 32000],
    );
    return { w, l };
  };
  const batch = async (sku = orange) => {
    const b = id();
    seq++;
    await app(
      `INSERT INTO core.inventory_batches (id, code, sku_id, received_at, qty_in_g, invoice_amount, status)
       VALUES ($1, $2, $3, now(), 50000, 1000000, 'ACTIVE')`,
      [b, `B261209-${seq}`, sku],
    );
    return b;
  };
  const setO = (w: string, set: string, params: unknown[] = []) =>
    app(`UPDATE core.wholesale_orders SET ${set} WHERE id = $1`, [w, ...params]);
  const confirm = (w: string, est: number) =>
    setO(w, `status = 'CONFIRMED', confirmed_by = $2, estimated_total = $3`, [userId, est]);
  /** xác nhận → soạn (cân thực g) → soạn xong (tiền = tiền thực) */
  const pickReady = async (w: string, l: string, g: number, amount: number) => {
    await setO(w, `status = 'PICKING', picking_by = $2`, [userId]);
    await app(
      `INSERT INTO core.wholesale_order_picks (id, order_id, line_id, batch_id, qty_g, weighed_by) VALUES ($1, $2, $3, $4, $5, $6)`,
      [id(), w, l, await batch(), g, userId],
    );
    await app(`UPDATE core.wholesale_order_lines SET actual_g = $2, actual_units = 0, amount = $3 WHERE id = $1`, [
      l,
      g,
      amount,
    ]);
    await setO(w, `status = 'READY', ready_by = $2, actual_subtotal = $3, actual_total = $3`, [userId, amount]);
  };
  const deliver = async (c: string, w: string, amount: number) => {
    await setO(w, `status = 'DELIVERED', dispatched_by = $2, delivered_by = $2, delivery_method = 'SELF_PICKUP'`, [
      userId,
    ]);
    // phát sinh do DB ghi lúc giao xong
    const [inv] = await app(
      `SELECT amount::int AS a FROM core.wholesale_receivables WHERE order_id = $1 AND entry_type = 'INVOICE'`,
      [w],
    );
    expect(inv?.['a'] ?? 0).toBe(amount);
  };
  const entry = async (
    c: string,
    type: string,
    amount: number,
    o: { order?: string; method?: string; reversalOf?: string; note?: string } = {},
  ) => {
    const e = id();
    await app(
      `INSERT INTO core.wholesale_receivables (id, customer_id, entry_type, amount, order_id, method, reversal_of_id, note, occurred_on, created_by)
       VALUES ($1, $2, $3::core."ReceivableEntryType", $4, $5, $6::core."ReceivablePaymentMethod", $7, $8,
               (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $9)`,
      [
        e,
        c,
        type,
        amount,
        o.order ?? null,
        o.method ?? (['PAYMENT', 'REFUND'].includes(type) ? 'CASH' : null),
        o.reversalOf ?? null,
        o.note ?? null,
        userId,
      ],
    );
    return e;
  };
  const state = async (w: string) =>
    (
      await app(
        `SELECT status, paid_amount::int AS paid, paid_at IS NOT NULL AS paid_at FROM core.wholesale_orders WHERE id = $1`,
        [w],
      )
    )[0];
  const balance = async (c: string) =>
    (await app(`SELECT balance_amount::int AS b FROM core.wholesale_customers WHERE id = $1`, [c]))[0]?.['b'];
  const reconcile = () => app(`SELECT * FROM core.receivable_reconcile()`);

  it('T14 — đơn 20 kg cam 32.000đ/kg, cân thực 20,3 kg ⇒ 649.600đ; giao xong ⇒ công nợ; thu hai lần ⇒ đã trả', async () => {
    const c = await customer({ terms: 7 });
    const { w, l } = await order(c);
    await confirm(w, 640000);
    await pickReady(w, l, 20300, 649600);
    await deliver(c, w, 649600);
    const [d] = await app(
      `SELECT due_date - (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS days, dispatched_at IS NOT NULL AS shipped
         FROM core.wholesale_orders WHERE id = $1`,
      [w],
    );
    expect(d).toEqual({ days: 7, shipped: true });
    expect(await balance(c)).toBe(649600);
    expect(await state(w)).toEqual({ status: 'DELIVERED', paid: 0, paid_at: false });
    await entry(c, 'PAYMENT', -300000, { method: 'BANK_TRANSFER' });
    expect(await state(w)).toEqual({ status: 'PARTIALLY_PAID', paid: 300000, paid_at: false });
    await entry(c, 'PAYMENT', -349600, { order: w });
    expect(await state(w)).toEqual({ status: 'PAID', paid: 649600, paid_at: true });
    expect(await balance(c)).toBe(0);
    expect(await reconcile()).toEqual([]);
  });

  it('máy trạng thái: bước sai / tiền chốt sai bước / đặt đã trả tay / xóa đơn đã xác nhận bị chặn', async () => {
    const c = await customer();
    const { w, l } = await order(c);
    await expect(setO(w, `status = 'READY'`)).rejects.toThrow(/không hợp lệ/);
    await expect(setO(w, `actual_total = 1, actual_subtotal = 1`)).rejects.toThrow(/soạn xong/);
    await expect(setO(w, `status = 'CONFIRMED', confirmed_by = $2`, [userId])).rejects.toThrow(); // thiếu tiền dự kiến
    await confirm(w, 640000);
    await expect(app(`DELETE FROM core.wholesale_orders WHERE id = $1`, [w])).rejects.toThrow(/đơn tạm/);
    await expect(setO(w, `estimated_total = 1`)).rejects.toThrow(/lúc xác nhận/);
    // dòng khóa sau đơn tạm; lô soạn chỉ khi đang soạn
    await expect(app(`UPDATE core.wholesale_order_lines SET ordered_g = 1 WHERE id = $1`, [l])).rejects.toThrow(
      /đơn tạm/,
    );
    await expect(
      app(
        `INSERT INTO core.wholesale_order_picks (id, order_id, line_id, batch_id, qty_g, weighed_by) VALUES ($1, $2, $3, $4, 1, $5)`,
        [id(), w, l, await batch(), userId],
      ),
    ).rejects.toThrow(/đang soạn/);
    await setO(w, `status = 'PICKING', picking_by = $2`, [userId]);
    // lô khác mặt hàng
    await expect(
      app(
        `INSERT INTO core.wholesale_order_picks (id, order_id, line_id, batch_id, qty_g, weighed_by) VALUES ($1, $2, $3, $4, 1, $5)`,
        [id(), w, l, await batch(boxSku), userId],
      ),
    ).rejects.toThrow(/không khớp/);
    // đang soạn: chỉ ghi số thực; không đổi giá
    await expect(app(`UPDATE core.wholesale_order_lines SET price_per_kg = 1 WHERE id = $1`, [l])).rejects.toThrow(
      /số thực/,
    );
    await app(
      `INSERT INTO core.wholesale_order_picks (id, order_id, line_id, batch_id, qty_g, weighed_by) VALUES ($1, $2, $3, $4, 100, $5)`,
      [id(), w, l, await batch(), userId],
    );
    await app(`UPDATE core.wholesale_order_lines SET actual_g = 100, actual_units = 0, amount = 3200 WHERE id = $1`, [
      l,
    ]);
    await setO(w, `status = 'READY', ready_by = $2, actual_subtotal = 3200, actual_total = 3200`, [userId]);
    await expect(setO(w, `status = 'PAID'`)).rejects.toThrow(/giao xong/);
    await expect(setO(w, `shipping_fee = 1`)).rejects.toThrow(/chiết khấu/);
    // giao thất bại: DELIVERING → READY xóa mốc xuất
    await setO(w, `status = 'DELIVERING', dispatched_by = $2, delivery_method = 'OTHER', delivery_party = 'Xe ôm'`, [
      userId,
    ]);
    await setO(w, `status = 'READY', dispatched_by = NULL`);
    expect((await app(`SELECT dispatched_at FROM core.wholesale_orders WHERE id = $1`, [w]))[0]).toEqual({
      dispatched_at: null,
    });
    // hủy được trước khi xuất (có lý do); đơn đã hủy không sửa
    await expect(setO(w, `status = 'CANCELLED', cancelled_by = $2`, [userId])).rejects.toThrow();
    await setO(w, `status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'Khách đổi ý'`, [userId]);
    await expect(setO(w, `note = 'x'`)).rejects.toThrow(/đã hủy/);
  });

  it('giá: loại giá phải khớp kiểu bán (giá / kg cho hàng cân, giá / đơn vị cho hàng đếm)', async () => {
    const pl = id();
    await app(
      `INSERT INTO core.wholesale_price_lists (id, code, name, valid_from, created_by) VALUES ($1, $2, 'Nhà hàng', current_date, $3)`,
      [pl, `BGS${++seq}`, userId],
    );
    await expect(
      app(
        `INSERT INTO core.wholesale_price_items (id, price_list_id, sku_id, price_per_unit) VALUES ($1, $2, $3, 50000)`,
        [id(), pl, orange],
      ),
    ).rejects.toThrow(/kiểu bán/);
    await app(
      `INSERT INTO core.wholesale_price_items (id, price_list_id, sku_id, price_per_kg) VALUES ($1, $2, $3, 32000)`,
      [id(), pl, orange],
    );
    await app(
      `INSERT INTO core.wholesale_price_items (id, price_list_id, sku_id, price_per_unit) VALUES ($1, $2, $3, 90000)`,
      [id(), pl, boxSku],
    );
    const c = await customer();
    const w = id();
    await app(
      `INSERT INTO core.wholesale_orders (id, code, customer_id, location_id, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [w, `DS261209-${++seq}`, c, whLoc, userId],
    );
    await expect(
      app(
        `INSERT INTO core.wholesale_order_lines (id, order_id, line_no, sku_id, ordered_units, price_per_kg) VALUES ($1, $2, 1, $3, 2, 90000)`,
        [id(), w, boxSku],
      ),
    ).rejects.toThrow(/kiểu bán/);
  });

  it('sổ công nợ chỉ thêm; số dư / số đã trả / phân bổ không ghi tay được', async () => {
    const c = await customer();
    const e = await entry(c, 'OPENING', 500000);
    await expect(app(`UPDATE core.wholesale_receivables SET amount = 1 WHERE id = $1`, [e])).rejects.toThrow();
    await expect(app(`DELETE FROM core.wholesale_receivables WHERE id = $1`, [e])).rejects.toThrow();
    await expect(app(`UPDATE core.wholesale_customers SET balance_amount = 0 WHERE id = $1`, [c])).rejects.toThrow(
      /permission denied/,
    );
    const { w } = await order(c);
    await expect(app(`UPDATE core.wholesale_orders SET paid_amount = 1 WHERE id = $1`, [w])).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      app(`INSERT INTO core.wholesale_payment_allocations (payment_id, order_id, amount) VALUES ($1, $2, 1)`, [e, w]),
    ).rejects.toThrow(/permission denied/);
    // dấu sai / thiếu phương thức / phát sinh cho đơn chưa giao / thu cho đơn tạm / điều chỉnh thiếu lý do
    await expect(entry(c, 'PAYMENT', 1000)).rejects.toThrow();
    await expect(entry(c, 'INVOICE', 1000, { order: w })).rejects.toThrow(/tự động/);
    await expect(entry(c, 'PAYMENT', -1000, { order: w })).rejects.toThrow(/đơn tạm/);
    await expect(entry(c, 'ADJUSTMENT', 1000)).rejects.toThrow();
    // đơn của khách khác
    await expect(entry(await customer(), 'PAYMENT', -1000, { order: w })).rejects.toThrow(/không thuộc khách/);
    expect(await balance(c)).toBe(500000);
  });

  it('phân bổ: đầu kỳ trả trước; cọc gắn đơn; hủy đơn ⇒ cọc thành tiền trả trước, trả cho đơn giao sau', async () => {
    const c = await customer();
    await entry(c, 'OPENING', 50000);
    // thu không gắn đơn ⇒ trả nợ đầu kỳ trước
    const a = await order(c, { g: 10000, price: 30000 });
    await confirm(a.w, 300000);
    await pickReady(a.w, a.l, 10000, 300000);
    await deliver(c, a.w, 300000);
    await entry(c, 'PAYMENT', -80000);
    expect(await state(a.w)).toMatchObject({ status: 'PARTIALLY_PAID', paid: 30000 });
    // cọc cho đơn mới (chưa soạn ⇒ tới tiền dự kiến)
    const b = await order(c, { g: 5000, price: 20000 });
    await confirm(b.w, 100000);
    await entry(c, 'PAYMENT', -100000, { order: b.w });
    expect(await state(b.w)).toMatchObject({ status: 'CONFIRMED', paid: 100000 });
    // hủy ⇒ số đã trả về 0, cọc chuyển trả cho đơn a (giao trước)
    await setO(b.w, `status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'Khách hủy'`, [userId]);
    expect(await state(b.w)).toMatchObject({ status: 'CANCELLED', paid: 0 });
    expect(await state(a.w)).toMatchObject({ status: 'PARTIALLY_PAID', paid: 130000 });
    expect(await balance(c)).toBe(50000 + 300000 - 80000 - 100000);
    expect(await reconcile()).toEqual([]);
  });

  it('bút toán đảo: phải bằng −bản gốc; không đảo phát sinh; đảo khoản thu ⇒ đơn về chưa trả', async () => {
    const c = await customer();
    const { w, l } = await order(c, { g: 1000, price: 32000 });
    await confirm(w, 32000);
    await pickReady(w, l, 1000, 32000);
    await deliver(c, w, 32000);
    const inv = (
      await app(`SELECT id FROM core.wholesale_receivables WHERE order_id = $1 AND entry_type = 'INVOICE'`, [w])
    )[0]?.['id'] as string;
    const p = await entry(c, 'PAYMENT', -32000);
    expect(await state(w)).toEqual({ status: 'PAID', paid: 32000, paid_at: true });
    await expect(entry(c, 'REVERSAL', 1000, { reversalOf: p, note: 'Ghi nhầm' })).rejects.toThrow(/không khớp/);
    await expect(entry(c, 'REVERSAL', -32000, { reversalOf: inv, order: w, note: 'Ghi nhầm' })).rejects.toThrow(
      /không khớp/,
    );
    await expect(entry(c, 'REVERSAL', 32000, { reversalOf: p })).rejects.toThrow(); // thiếu lý do
    await entry(c, 'REVERSAL', 32000, { reversalOf: p, note: 'Ghi nhầm' });
    await expect(entry(c, 'REVERSAL', 32000, { reversalOf: p, note: 'Ghi nhầm' })).rejects.toThrow(); // đảo hai lần
    expect(await state(w)).toEqual({ status: 'DELIVERED', paid: 0, paid_at: false });
    expect(await balance(c)).toBe(32000);
    expect(await reconcile()).toEqual([]);
  });

  it('khách mới: số dư luôn bắt đầu 0 (chỉ sổ công nợ đổi số dư)', async () => {
    const c = id();
    await app(
      `INSERT INTO core.wholesale_customers (id, code, name, balance_amount, created_by) VALUES ($1, $2, 'Khách', 777, $3)`,
      [c, `KS${++seq}`, userId],
    );
    expect(await balance(c)).toBe(0);
    expect(await reconcile()).toEqual([]);
  });

  it('T14 ở DB: thành tiền dòng = giá × cân; tiền thực = Σ dòng − chiết khấu + phí; dòng chưa cân không chốt được', async () => {
    const c = await customer();
    const { w, l } = await order(c);
    await setO(w, `discount_bps = 500, shipping_fee = 30000`);
    // tiền dự kiến sai ⇒ chặn; đúng = 640.000 − 5% (32.000) + 30.000
    await expect(confirm(w, 640000)).rejects.toThrow(/dự kiến/);
    await confirm(w, 638000);
    await setO(w, `status = 'PICKING', picking_by = $2`, [userId]);
    await expect(
      setO(w, `status = 'READY', ready_by = $2, actual_subtotal = 1, actual_total = 1`, [userId]),
    ).rejects.toThrow(/chưa cân/);
    await expect(
      app(`UPDATE core.wholesale_order_lines SET actual_g = 20300, actual_units = 0, amount = 649599 WHERE id = $1`, [
        l,
      ]),
    ).rejects.toThrow(/wholesale_order_lines_amount/);
    await app(
      `INSERT INTO core.wholesale_order_picks (id, order_id, line_id, batch_id, qty_g, weighed_by) VALUES ($1, $2, $3, $4, 20300, $5)`,
      [id(), w, l, await batch(), userId],
    );
    await app(
      `UPDATE core.wholesale_order_lines SET actual_g = 20300, actual_units = 0, amount = 649600 WHERE id = $1`,
      [l],
    );
    await expect(
      setO(w, `status = 'READY', ready_by = $2, actual_subtotal = 649600, actual_total = 649600`, [userId]),
    ).rejects.toThrow(/không khớp số cân/);
    // 649.600 − 32.480 + 30.000 = 647.120
    await setO(w, `status = 'READY', ready_by = $2, actual_subtotal = 649600, actual_total = 647120`, [userId]);
    // giao thẳng khi soạn xong chỉ khi khách tự lấy
    await expect(
      setO(w, `status = 'DELIVERED', dispatched_by = $2, delivered_by = $2, delivery_method = 'INTERNAL_SHIPPER'`, [
        userId,
      ]),
    ).rejects.toThrow(/tự lấy/);
  });

  it('vòng giao: đang giao → thất bại → soạn xong → đang giao → giao xong → trả một phần → đã trả; đang giao không hủy được', async () => {
    const c = await customer();
    const { w, l } = await order(c, { g: 1000, price: 50000 });
    await confirm(w, 50000);
    await pickReady(w, l, 1000, 50000);
    const ship = () =>
      setO(w, `status = 'DELIVERING', dispatched_by = $2, delivery_method = 'INTERNAL_SHIPPER'`, [userId]);
    await ship();
    await expect(
      setO(w, `status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'Khách hủy'`, [userId]),
    ).rejects.toThrow(/không hợp lệ/);
    await setO(w, `status = 'READY', dispatched_by = NULL`);
    await ship();
    await setO(w, `status = 'DELIVERED', delivered_by = $2`, [userId]);
    await entry(c, 'PAYMENT', -20000);
    expect(await state(w)).toMatchObject({ status: 'PARTIALLY_PAID', paid: 20000 });
    await entry(c, 'PAYMENT', -30000);
    expect(await state(w)).toEqual({ status: 'PAID', paid: 50000, paid_at: true });
    await expect(setO(w, `status = 'READY'`)).rejects.toThrow(/không hợp lệ/);
    // không thu cho đơn đã hủy; ngày ghi ở tương lai / lùi quá 31 ngày (trừ đầu kỳ)
    const x = await order(c);
    await setO(x.w, `status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'Khách hủy'`, [userId]);
    await expect(entry(c, 'PAYMENT', -1000, { order: x.w })).rejects.toThrow(/đã hủy/);
    const at = (d: string, type: string, amt: number) =>
      app(
        `INSERT INTO core.wholesale_receivables (id, customer_id, entry_type, amount, method, occurred_on, created_by)
         VALUES ($1, $2, $3::core."ReceivableEntryType", $4, CASE WHEN $3 = 'PAYMENT' THEN 'CASH'::core."ReceivablePaymentMethod" END,
                 (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + $5::int, $6)`,
        [id(), c, type, amt, Number(d), userId],
      );
    await expect(at('1', 'PAYMENT', -1000)).rejects.toThrow(/tương lai/);
    await expect(at('-40', 'PAYMENT', -1000)).rejects.toThrow(/31 ngày/);
    await at('-400', 'OPENING', 1000);
    expect(await reconcile()).toEqual([]);
  });

  it('phân bổ theo ngày: nợ đầu kỳ ghi ngày cũ trả trước; cọc lớn hơn tiền thực ⇒ phần dư trả đơn khác; tính lại không đổi kết quả', async () => {
    const c = await customer();
    // cọc 100.000 cho đơn dự kiến 100.000, cân thực chỉ 60.000 ⇒ 40.000 dư
    const a = await order(c, { g: 5000, price: 20000 });
    await confirm(a.w, 100000);
    await entry(c, 'PAYMENT', -100000, { order: a.w });
    await pickReady(a.w, a.l, 3000, 60000);
    expect(await state(a.w)).toMatchObject({ status: 'READY', paid: 60000 });
    await deliver(c, a.w, 60000);
    expect(await state(a.w)).toEqual({ status: 'PAID', paid: 60000, paid_at: true });
    // nợ đầu kỳ ghi lùi 10 ngày (cũ hơn đơn) ⇒ phần dư 40.000 trả nợ đầu kỳ, không trả đơn mới
    await app(
      `INSERT INTO core.wholesale_receivables (id, customer_id, entry_type, amount, occurred_on, created_by)
       VALUES ($1, $2, 'OPENING', 30000, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 10, $3)`,
      [id(), c, userId],
    );
    const b = await order(c, { g: 1000, price: 50000 });
    await confirm(b.w, 50000);
    await pickReady(b.w, b.l, 1000, 50000);
    await deliver(c, b.w, 50000);
    expect(await state(b.w)).toMatchObject({ status: 'PARTIALLY_PAID', paid: 10000 });
    // trả lại tiền thừa không hụt phân bổ; tính lại hai lần cho cùng kết quả
    const before = await app(
      `SELECT payment_id, order_id, amount::int FROM core.wholesale_payment_allocations a
                               JOIN core.wholesale_orders w ON w.id = a.order_id WHERE w.customer_id = $1 ORDER BY 1, 2`,
      [c],
    );
    await app(`SELECT core.wholesale_allocate($1)`, [c]);
    await app(`SELECT core.wholesale_allocate($1)`, [c]);
    const after = await app(
      `SELECT payment_id, order_id, amount::int FROM core.wholesale_payment_allocations a
                              JOIN core.wholesale_orders w ON w.id = a.order_id WHERE w.customer_id = $1 ORDER BY 1, 2`,
      [c],
    );
    expect(after).toEqual(before);
    expect(await balance(c)).toBe(-100000 + 60000 + 30000 + 50000);
    expect(await reconcile()).toEqual([]);
  });

  it('ghi thu đồng thời cho cùng khách (không khóa trước) không kẹt khóa; số dư + phân bổ khớp', async () => {
    const c = await customer();
    const { w, l } = await order(c, { g: 10000, price: 100000 });
    await confirm(w, 1000000);
    await pickReady(w, l, 10000, 1000000);
    await deliver(c, w, 1000000);
    const pay = async () => {
      const cl = new Client({ connectionString: db.roleUrl('app_rw') });
      await cl.connect();
      try {
        await cl.query('BEGIN');
        await cl.query(
          `INSERT INTO core.wholesale_receivables (id, customer_id, entry_type, amount, method, occurred_on, created_by)
           VALUES ($1, $2, 'PAYMENT', -10000, 'CASH', (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $3)`,
          [id(), c, userId],
        );
        await new Promise((r) => setTimeout(r, 20));
        await cl.query(
          `INSERT INTO core.wholesale_receivables (id, customer_id, entry_type, amount, method, occurred_on, created_by)
           VALUES ($1, $2, 'PAYMENT', -10000, 'CASH', (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $3)`,
          [id(), c, userId],
        );
        await cl.query('COMMIT');
      } finally {
        await cl.end();
      }
    };
    await Promise.all(Array.from({ length: 10 }, pay));
    expect(await state(w)).toMatchObject({ status: 'PARTIALLY_PAID', paid: 200000 });
    expect(await balance(c)).toBe(800000);
    expect(await reconcile()).toEqual([]);
  });
});
