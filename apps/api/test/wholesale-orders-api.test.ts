import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schemaErrors } from './helpers/contract';
import { type AdminEnv, startAdminEnv } from './helpers/admin-env';

// CP16 lát 3 — đơn sỉ: lên đơn tạm (giá bảng giá / nhập tay có nhật ký), xác nhận (hạn mức công nợ T15, cảnh báo thiếu
// tồn), sửa sau xác nhận chỉ thông tin giao, hủy (Master, có lý do). PostgreSQL + Redis thật.

type Order = {
  id: string;
  code: string;
  status: string;
  version: number;
  estimated_total: number | null;
  ordered_subtotal: number;
  delivery_address: string | null;
  lines: {
    price_per_kg: number | null;
    price_per_unit: number | null;
    list_price: number | null;
    price_overridden: boolean;
    ordered_g: number;
    ordered_units: number;
    estimated_amount: number;
  }[];
  credit: { needs_override: boolean; over_limit: boolean; exposure: number } | null;
  stock_shortages: { sku_id: string; available_g: number }[];
};

describe('Đơn sỉ (CP16 lát 3)', () => {
  let e: AdminEnv;
  let loc: string;
  let transit: string;
  let grape: string; // hàng cân, có 10 kg ở kho
  let box: string; // thùng 5 kg của nho
  let melon: string; // hàng đếm
  let svc: string;
  let list: string;
  const err = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];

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
    transit = (await q(`SELECT id FROM core.locations WHERE warehouse_id = $1 AND type = 'IN_TRANSIT'`, [wh]))[0]?.[
      'id'
    ] as string;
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
    svc = await sku('SERVICE');
    box = randomUUID();
    await q(
      `INSERT INTO core.sku_units (id, sku_id, unit_code, name, factor_g, is_variable, for_purchase) VALUES ($1, $2, 'BOX', 'Thùng', 5000, false, true)`,
      [box, grape],
    );
    const r = await e.master.post('/admin/receipts', {
      supplier_id: supplier,
      location_id: loc,
      lines: [{ sku_id: grape, containers: 0, gross_g: 10000, invoice_price_per_kg: 30000 }],
    });
    expect(r.status).toBe(201);
    expect(
      (await e.master.post(`/admin/receipts/${r.body.id as string}/complete`, { version: r.body.version })).status,
    ).toBe(200);
    const pl = await e.master.post('/admin/wholesale-price-lists', {
      name: 'Nhà hàng',
      valid_from: '2026-01-01',
      items: [
        { sku_id: grape, price_per_kg: 45000, min_qty_g: 2000 },
        { sku_id: melon, price_per_unit: 20000 },
      ],
    });
    expect(pl.status).toBe(201);
    list = pl.body.id as string;
  }, 300_000);
  afterAll(async () => {
    await e?.close();
  });

  const customer = async (extra: Record<string, unknown> = {}) => {
    const c = await e.master.post('/admin/wholesale-customers', {
      name: `Khách ${e.hex()}`,
      price_list_id: list,
      address: '5 Nguyễn Huệ, Quận 1',
      ...extra,
    });
    expect(c.status).toBe(201);
    return c.body.id as string;
  };
  const create = (customer_id: string, lines: unknown[], extra: Record<string, unknown> = {}) =>
    e.master.post('/admin/wholesale-orders', { customer_id, location_id: loc, lines, ...extra });
  const audits = (id: string) =>
    e.db.q(`SELECT action, before, after FROM audit.logs WHERE resource_id = $1 ORDER BY at, id`, [id]);

  it('lên đơn tạm: giá bảng giá, giá nhập tay ghi nhật ký, quy đổi thùng, địa chỉ chép từ khách, thiếu tồn cảnh báo', async () => {
    const c = await customer();
    const r = await create(
      c,
      [
        { sku_id: grape, sku_unit_id: box, unit_qty: 3 }, // 15 kg × 45.000 (giá bảng) — kho chỉ 10 kg
        { sku_id: melon, ordered_units: 4, price_per_unit: 18000 }, // giá nhập tay
      ],
      { shipping_fee: 30000, discount_bps: 500 },
    );
    expect(r.status).toBe(201);
    expect(schemaErrors('WholesaleOrder', r.body)).toEqual([]);
    const o = r.body as Order;
    expect(o.code).toMatch(/^DS[0-9]{6}-[0-9]+$/);
    expect(o).toMatchObject({
      status: 'DRAFT',
      version: 0,
      estimated_total: null,
      delivery_address: '5 Nguyễn Huệ, Quận 1',
    });
    expect(o.lines).toMatchObject([
      { ordered_g: 15000, price_per_kg: 45000, list_price: 45000, price_overridden: false, estimated_amount: 675000 },
      { ordered_units: 4, price_per_unit: 18000, list_price: 20000, price_overridden: true, estimated_amount: 72000 },
    ]);
    expect(o.ordered_subtotal).toBe(747000);
    expect(o.stock_shortages).toEqual([
      expect.objectContaining({ sku_id: grape, available_g: 10000 }),
      expect.objectContaining({ sku_id: melon, available_units: 0 }),
    ]);
    expect(o.credit).toMatchObject({ needs_override: false });
    const [a] = await audits(o.id);
    const text = JSON.stringify(a);
    expect(text).not.toContain('Nguyễn Huệ');
    expect((a?.after as { price_overrides: unknown[] }).price_overrides).toEqual([
      { line_no: 2, sku_id: melon, list_price: 20000, price: 18000 },
    ]);
    const [row] = await e.db.q(
      `SELECT encode(delivery_address_enc, 'escape') AS a FROM core.wholesale_orders WHERE id = $1`,
      [o.id],
    );
    expect(String(row?.['a'])).not.toContain('Nguyễn');

    // xác nhận: tiền dự kiến = 747.000 − 5% (37.350) + 30.000 = 739.650
    const cf = await e.master.post(`/admin/wholesale-orders/${o.id}/confirm`, { version: 0 });
    expect(cf.status).toBe(200);
    expect(schemaErrors('WholesaleOrder', cf.body)).toEqual([]);
    expect(cf.body).toMatchObject({ status: 'CONFIRMED', estimated_total: 739650, version: 1 });
    expect((cf.body as Order).stock_shortages).toHaveLength(2);
    // đọc lại (GET, ngoài thao tác ghi) vẫn tính được hạn mức + thiếu tồn
    const g = await e.master.get(`/admin/wholesale-orders/${o.id}`);
    expect(g.status).toBe(200);
    expect(g.body).toMatchObject({ credit: { needs_override: false }, stock_shortages: expect.any(Array) });
  });

  it('kiểm dòng: kiểu số lượng theo kiểu bán, thiếu giá, dưới tối thiểu, dịch vụ, khách lưu trữ, vị trí đang vận chuyển', async () => {
    const c = await customer();
    const noList = await customer({ price_list_id: null });
    for (const [cust, lines] of [
      [c, [{ sku_id: grape, ordered_units: 3 }]],
      [c, [{ sku_id: melon, ordered_units: 2, ordered_g: 500 }]],
      [c, [{ sku_id: melon, ordered_units: 2, price_per_kg: 1000 }]],
      [c, [{ sku_id: grape, ordered_g: 1000 }]], // dưới 2 kg tối thiểu, không giá tay
      [noList, [{ sku_id: grape, ordered_g: 5000 }]], // khách không có bảng giá
      [c, [{ sku_id: svc, ordered_units: 1, price_per_unit: 1000 }]],
      [c, [{ sku_id: grape, ordered_g: 1000, unit_qty: 2 }]],
      [c, [{ sku_id: melon, sku_unit_id: box, unit_qty: 1 }]],
    ] as const)
      expect(err(await create(cust, [...lines]))).toEqual([400, 'INVALID_REQUEST']);
    // dưới tối thiểu nhưng nhập giá tay ⇒ được, không có giá bảng
    const ok = await create(c, [{ sku_id: grape, ordered_g: 1000, price_per_kg: 50000 }]);
    expect(ok.status).toBe(201);
    expect((ok.body as Order).lines[0]).toMatchObject({ list_price: null, price_overridden: true });
    expect(err(await create(c, [{ sku_id: grape, ordered_g: 5000 }], { location_id: transit }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    expect(
      err(await create(c, [{ sku_id: grape, ordered_g: 5000 }], { discount_bps: 100, discount_amount: 1000 })),
    ).toEqual([400, 'INVALID_REQUEST']);
    expect(err(await create(c, [{ sku_id: grape, ordered_g: 5000 }], { delivery_method: 'OTHER' }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    expect((await create(c, [])).status).toBe(400);
    const arch = await customer();
    await e.master.patch(`/admin/wholesale-customers/${arch}`, { version: 0, archived: true });
    expect(err(await create(arch, [{ sku_id: grape, ordered_g: 5000 }]))).toEqual([400, 'INVALID_REQUEST']);
  });

  it('T15: vượt hạn mức ⇒ cần Master xác nhận kèm lý do; người khác có quyền sửa đơn vẫn không vượt được', async () => {
    const c = await customer({ credit_limit: 500_000 });
    const a = (await create(c, [{ sku_id: grape, ordered_g: 5000 }])).body as Order; // 225.000
    expect((await e.master.post(`/admin/wholesale-orders/${a.id}/confirm`, { version: 0 })).status).toBe(200);
    const b = (await create(c, [{ sku_id: grape, ordered_g: 8000 }])).body as Order; // 360.000 ⇒ 585.000 > 500.000
    expect(b.credit).toMatchObject({ over_limit: true, exposure: 585000, needs_override: true });
    const r = await e.master.post(`/admin/wholesale-orders/${b.id}/confirm`, { version: 0 });
    expect(err(r)).toEqual([422, 'APPROVAL_REQUIRED']);
    expect((r.body as { details: { exposure: number } }).details).toMatchObject({
      exposure: 585000,
      credit_limit: 500000,
    });

    const sm = await e.storeManager({ grants: ['wholesale:write'] });
    expect(
      err(
        await sm.post(`/admin/wholesale-orders/${b.id}/confirm`, { version: 0, credit_override_reason: 'Khách quen' }),
      ),
    ).toEqual([403, 'ACTION_FORBIDDEN']);
    const ok = await e.master.post(`/admin/wholesale-orders/${b.id}/confirm`, {
      version: 0,
      credit_override_reason: 'Khách quen, trả cuối tháng',
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      status: 'CONFIRMED',
      credit_override_reason: 'Khách quen, trả cuối tháng',
      credit_override_by: e.masterId,
    });
    expect((await audits(b.id)).map((x) => x.action)).toContain('wholesale_order.confirm_credit_override');
    // không vượt mà vẫn gửi lý do ⇒ 400
    const d = await customer();
    const x = (await create(d, [{ sku_id: grape, ordered_g: 5000 }])).body as Order;
    expect(
      err(
        await e.master.post(`/admin/wholesale-orders/${x.id}/confirm`, { version: 0, credit_override_reason: 'thừa' }),
      ),
    ).toEqual([400, 'INVALID_REQUEST']);
  });

  it('sau xác nhận: chỉ sửa thông tin giao; không xóa; hủy chỉ Master có lý do; phiên bản; danh sách', async () => {
    const c = await customer();
    const o = (await create(c, [{ sku_id: grape, ordered_g: 3000 }])).body as Order;
    // đơn tạm: sửa dòng + xóa được
    const u = await e.master.patch(`/admin/wholesale-orders/${o.id}`, {
      version: 0,
      lines: [{ sku_id: grape, ordered_g: 4000 }],
    });
    expect(u.status).toBe(200);
    expect(u.body).toMatchObject({ version: 1, ordered_subtotal: 180000 });
    expect(err(await e.master.patch(`/admin/wholesale-orders/${o.id}`, { version: 0, note: 'x' }))).toEqual([
      409,
      'VERSION_CONFLICT',
    ]);
    await e.master.post(`/admin/wholesale-orders/${o.id}/confirm`, { version: 1 });
    expect(
      err(
        await e.master.patch(`/admin/wholesale-orders/${o.id}`, {
          version: 2,
          lines: [{ sku_id: grape, ordered_g: 5000 }],
        }),
      ),
    ).toEqual([409, 'INVALID_STATE_TRANSITION']);
    expect(err(await e.master.patch(`/admin/wholesale-orders/${o.id}`, { version: 2, shipping_fee: 1 }))).toEqual([
      409,
      'INVALID_STATE_TRANSITION',
    ]);
    const addr = await e.master.patch(`/admin/wholesale-orders/${o.id}`, {
      version: 2,
      delivery_address: '9 Lê Lợi',
      recipient_phone: '0912 000 111',
      delivery_method: 'INTERNAL_SHIPPER',
    });
    expect(addr.status).toBe(200);
    expect(addr.body).toMatchObject({
      delivery_address: '9 Lê Lợi',
      recipient_phone: '+84912000111',
      estimated_total: 180000,
    });
    expect(JSON.stringify(await audits(o.id))).not.toContain('Lê Lợi');
    expect(err(await e.master.delete(`/admin/wholesale-orders/${o.id}`))).toEqual([409, 'INVALID_STATE_TRANSITION']);

    const sm = await e.storeManager({ grants: ['wholesale:write'] });
    expect(err(await sm.post(`/admin/wholesale-orders/${o.id}/cancel`, { version: 3, reason: 'Khách hủy' }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    expect((await e.master.post(`/admin/wholesale-orders/${o.id}/cancel`, { version: 3, reason: 'x' })).status).toBe(
      400,
    );
    const cx = await e.master.post(`/admin/wholesale-orders/${o.id}/cancel`, { version: 3, reason: 'Khách hủy' });
    expect(cx.status).toBe(200);
    expect(cx.body).toMatchObject({ status: 'CANCELLED', cancel_reason: 'Khách hủy' });
    expect(err(await e.master.patch(`/admin/wholesale-orders/${o.id}`, { version: 4, note: 'y' }))).toEqual([
      409,
      'INVALID_STATE_TRANSITION',
    ]);

    const d = (await create(c, [{ sku_id: grape, ordered_g: 3000 }])).body as Order;
    expect((await e.master.delete(`/admin/wholesale-orders/${d.id}`)).status).toBe(200);
    expect((await e.master.get(`/admin/wholesale-orders/${d.id}`)).status).toBe(404);

    const l = await e.master.get(`/admin/wholesale-orders?customer_id=${c}`);
    expect(schemaErrors('WholesaleOrderList', l.body)).toEqual([]);
    expect(l.body.items).toEqual([expect.objectContaining({ id: o.id, status: 'CANCELLED' })]);
    expect((await e.master.get(`/admin/wholesale-orders?status=CANCELLED&limit=1`)).body.items).toHaveLength(1);
    // cửa hàng trưởng xem được, không tạo được
    const viewer = await e.storeManager();
    expect((await viewer.get(`/admin/wholesale-orders/${o.id}`)).status).toBe(200);
    expect(
      err(
        await viewer.post('/admin/wholesale-orders', {
          customer_id: c,
          location_id: loc,
          lines: [{ sku_id: grape, ordered_g: 3000 }],
        }),
      ),
    ).toEqual([403, 'ACTION_FORBIDDEN']);
  });

  it('sửa theo review: chỉ Master xác nhận; xác nhận song song không cùng lọt hạn mức; khách còn đơn không lưu trữ; số gốc khớp thùng', async () => {
    const c = await customer({ credit_limit: 500_000 });
    const sm = await e.storeManager({ grants: ['wholesale:write'] });
    const a = (await create(c, [{ sku_id: grape, ordered_g: 8000 }])).body as Order; // 360.000
    const b = (await create(c, [{ sku_id: grape, ordered_g: 8000 }])).body as Order; // 360.000
    expect(err(await sm.post(`/admin/wholesale-orders/${a.id}/confirm`, { version: 0 }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    const rs = await Promise.all(
      [a, b].map((o) => e.master.post(`/admin/wholesale-orders/${o.id}/confirm`, { version: 0 })),
    );
    expect(rs.map((r) => r.status).sort()).toEqual([200, 422]);
    expect(err(await e.master.patch(`/admin/wholesale-customers/${c}`, { version: 0, archived: true }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    expect(err(await create(c, [{ sku_id: grape, sku_unit_id: box, unit_qty: 3, ordered_g: 1000 }]))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    const ok = await create(c, [{ sku_id: grape, sku_unit_id: box, unit_qty: 3, ordered_g: 15000 }]);
    expect(ok.status).toBe(201);
  });
});
