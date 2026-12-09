import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schemaErrors } from './helpers/contract';
import { type AdminEnv, startAdminEnv } from './helpers/admin-env';

// CP16 lát 2 — khách sỉ + bảng giá sỉ (PostgreSQL + Redis thật).
// Cổng: số điện thoại / địa chỉ mã hóa, không lộ ở danh sách / nhật ký; loại giá khớp kiểu bán; khóa phiên bản.

describe('API khách sỉ + bảng giá sỉ (CP16 lát 2)', () => {
  let e: AdminEnv;
  const err = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];

  beforeAll(async () => {
    e = await startAdminEnv();
  });
  afterAll(async () => {
    await e?.close();
  });

  async function newSku(sale_unit_type = 'WEIGHT', extra: Record<string, unknown> = {}) {
    const c = await e.master.post('/admin/categories', { name: `DM ${e.hex()}` });
    const p = await e.master.post('/admin/products', { category_id: c.body.id as string, name: `SP ${e.hex()}` });
    const r = await e.master.post('/admin/skus', {
      product_id: p.body.id as string,
      sku_code: `W-${e.hex()}`,
      name: `Hàng ${e.hex()}`,
      sale_unit_type,
      ...extra,
    });
    expect(r.status).toBe(201);
    return r.body as { id: string };
  }
  const audits = (resourceId: string) =>
    e.db.q(`SELECT action, before, after FROM audit.logs WHERE resource_id = $1 ORDER BY at, id`, [resourceId]);

  it('bảng giá: tạo / sửa / thay dòng; loại giá khớp kiểu bán; không bán sỉ giỏ quà; phiên bản; lưu trữ', async () => {
    const kg = await newSku('WEIGHT');
    const pc = await newSku('PIECE_FIXED');
    const svc = await newSku('SERVICE');
    const r = await e.master.post('/admin/wholesale-price-lists', {
      name: 'Nhà hàng',
      valid_from: '2026-01-01',
      items: [
        { sku_id: kg.id, price_per_kg: 45000, min_qty_g: 5000 },
        { sku_id: pc.id, price_per_unit: 12000 },
      ],
    });
    expect(r.status).toBe(201);
    expect(schemaErrors('WholesalePriceList', r.body)).toEqual([]);
    expect(r.body).toMatchObject({ code: expect.stringMatching(/^BGS[0-9]{4}$/), version: 0, customer_count: 0 });
    const id = r.body.id as string;

    // sai loại giá / giỏ quà / dịch vụ / trùng / ngày ngược
    for (const items of [
      [{ sku_id: kg.id, price_per_unit: 1000 }],
      [{ sku_id: pc.id, price_per_kg: 1000 }],
      [{ sku_id: kg.id, price_per_kg: 1000, price_per_unit: 1000 }],
      [{ sku_id: svc.id, price_per_unit: 1000 }],
      [
        { sku_id: kg.id, price_per_kg: 1000 },
        { sku_id: kg.id, price_per_kg: 2000 },
      ],
    ])
      expect(
        err(await e.master.post('/admin/wholesale-price-lists', { name: 'x', valid_from: '2026-01-01', items })),
      ).toEqual([400, 'INVALID_REQUEST']);
    expect(
      err(
        await e.master.post('/admin/wholesale-price-lists', {
          name: 'x',
          valid_from: '2026-02-01',
          valid_to: '2026-01-01',
        }),
      ),
    ).toEqual([400, 'INVALID_REQUEST']);
    expect(
      (
        await e.master.post('/admin/wholesale-price-lists', {
          name: 'x',
          valid_from: '2026-01-01',
          items: [{ sku_id: kg.id, price_per_kg: 0 }],
        })
      ).status,
    ).toBe(400);

    // sửa: thay toàn bộ dòng; phiên bản cũ ⇒ 409
    const u = await e.master.patch(`/admin/wholesale-price-lists/${id}`, {
      version: 0,
      items: [{ sku_id: kg.id, price_per_kg: 43000 }],
    });
    expect(u.status).toBe(200);
    expect(u.body).toMatchObject({ version: 1, items: [{ sku_id: kg.id, price_per_kg: 43000, price_per_unit: null }] });
    expect(err(await e.master.patch(`/admin/wholesale-price-lists/${id}`, { version: 0, name: 'y' }))).toEqual([
      409,
      'VERSION_CONFLICT',
    ]);
    expect((await e.master.patch(`/admin/wholesale-price-lists/${id}`, { version: 1 })).status).toBe(400);
    const [a1, a2] = await audits(id);
    expect(a1?.action).toBe('wholesale_price_list.create');
    expect((a2?.after as { items: unknown[] }).items).toHaveLength(1);

    // khách đang dùng ⇒ không lưu trữ được
    const c = await e.master.post('/admin/wholesale-customers', { name: 'Nhà hàng Sen', price_list_id: id });
    expect(c.status).toBe(201);
    expect(err(await e.master.patch(`/admin/wholesale-price-lists/${id}`, { version: 1, archived: true }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    const g = await e.master.get(`/admin/wholesale-price-lists/${id}`);
    expect(g.body).toMatchObject({ customer_count: 1 });
    const l = await e.master.get('/admin/wholesale-price-lists');
    expect(schemaErrors('WholesalePriceListSummaryList', l.body)).toEqual([]);
    expect(l.body.items).toContainEqual(expect.objectContaining({ id, item_count: 1, customer_count: 1 }));

    await e.master.patch(`/admin/wholesale-customers/${c.body.id as string}`, { version: 0, price_list_id: null });
    const ar = await e.master.patch(`/admin/wholesale-price-lists/${id}`, { version: 1, archived: true });
    expect(ar.status).toBe(200);
    expect((await e.master.get('/admin/wholesale-price-lists')).body.items).not.toContainEqual(
      expect.objectContaining({ id }),
    );
    // bảng giá lưu trữ không gán được cho khách
    expect(err(await e.master.post('/admin/wholesale-customers', { name: 'K', price_list_id: id }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
  });

  it('khách sỉ: số điện thoại / địa chỉ mã hóa; danh sách che; tìm theo số; nhật ký không chứa thông tin cá nhân', async () => {
    const r = await e.master.post('/admin/wholesale-customers', {
      name: 'Quán Cơm Bà Ba',
      contact_name: 'Chị Ba',
      phone: '0912 345 679',
      address: '5 Nguyễn Huệ, Quận 1',
      tax_code: '0312345678',
      credit_limit: 5_000_000,
      payment_terms_days: 15,
      note: 'Giao trước 7 giờ',
    });
    expect(r.status).toBe(201);
    expect(schemaErrors('WholesaleCustomer', r.body)).toEqual([]);
    expect(r.body).toMatchObject({
      code: expect.stringMatching(/^KS[0-9]{4}$/),
      phone: '+84912345679',
      phone_masked: '+84••••••679',
      address: '5 Nguyễn Huệ, Quận 1',
      balance_amount: 0,
      over_credit_limit: false,
      version: 0,
    });
    const id = r.body.id as string;
    const [row] = await e.db.q(
      `SELECT encode(phone_enc, 'escape') AS p, encode(address_enc, 'escape') AS a FROM core.wholesale_customers WHERE id = $1`,
      [id],
    );
    expect(String(row?.['p'])).not.toContain('912345679');
    expect(String(row?.['a'])).not.toContain('Nguyễn');

    const byPhone = await e.master.get(`/admin/wholesale-customers?q=${encodeURIComponent('+84 912 345 679')}`);
    expect(schemaErrors('WholesaleCustomerList', byPhone.body)).toEqual([]);
    expect(byPhone.body.items).toEqual([
      expect.objectContaining({ id, phone: null, address: null, note: null, phone_masked: '+84••••••679' }),
    ]);
    expect((await e.master.get(`/admin/wholesale-customers?q=${encodeURIComponent('%')}`)).body.items).toEqual([]);
    expect((await e.master.get(`/admin/wholesale-customers?q=${encodeURIComponent('bà ba')}`)).body.items).toHaveLength(
      1,
    );

    const u = await e.master.patch(`/admin/wholesale-customers/${id}`, {
      version: 0,
      phone: null,
      address: '9 Lê Lợi',
    });
    expect(u.status).toBe(200);
    expect(u.body).toMatchObject({ phone: null, phone_masked: null, address: '9 Lê Lợi', version: 1 });
    const logs = JSON.stringify(await audits(id));
    for (const pii of ['912345679', 'Nguyễn Huệ', 'Lê Lợi', 'Chị Ba', 'Giao trước']) expect(logs).not.toContain(pii);
    expect(logs).toContain('changed_pii');

    // số dư không đặt được qua giao diện lập trình; số / mã số thuế sai; phiên bản cũ
    expect((await e.master.patch(`/admin/wholesale-customers/${id}`, { version: 1, balance_amount: 1 })).status).toBe(
      400,
    );
    expect(err(await e.master.post('/admin/wholesale-customers', { name: 'x', phone: '12345678901' }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    expect((await e.master.post('/admin/wholesale-customers', { name: 'x', tax_code: '123' })).status).toBe(400);
    expect(err(await e.master.patch(`/admin/wholesale-customers/${id}`, { version: 0, name: 'y' }))).toEqual([
      409,
      'VERSION_CONFLICT',
    ]);

    // lưu trữ ⇒ khỏi danh sách mặc định
    await e.master.patch(`/admin/wholesale-customers/${id}`, { version: 1, archived: true });
    expect((await e.master.get(`/admin/wholesale-customers?q=${encodeURIComponent('bà ba')}`)).body.items).toEqual([]);
    expect(
      (await e.master.get(`/admin/wholesale-customers?q=${encodeURIComponent('bà ba')}&include_archived=true`)).body
        .items,
    ).toHaveLength(1);
  });

  it('quyền: cửa hàng trưởng chỉ xem; phân trang theo mã', async () => {
    for (let i = 0; i < 3; i++) await e.master.post('/admin/wholesale-customers', { name: `Trang ${i}` });
    const sm = await e.storeManager();
    expect((await sm.get('/admin/wholesale-customers')).status).toBe(200);
    expect(err(await sm.post('/admin/wholesale-customers', { name: 'x' }))).toEqual([403, 'ACTION_FORBIDDEN']);
    expect(err(await sm.post('/admin/wholesale-price-lists', { name: 'x', valid_from: '2026-01-01' }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);

    const p1 = await e.master.get('/admin/wholesale-customers?limit=2');
    expect(p1.body.items).toHaveLength(2);
    const p2 = await e.master.get(`/admin/wholesale-customers?limit=2&after=${p1.body.next_after as string}`);
    const codes = [...p1.body.items, ...p2.body.items].map((c: { code: string }) => c.code);
    expect(codes).toEqual([...codes].sort());
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('sửa theo review: bỏ lưu trữ khách gắn bảng giá đã lưu trữ ⇒ chặn; còn nợ không lưu trữ; khóa mã hóa theo dòng; PATCH sai loại giá', async () => {
    const pl = await e.master.post('/admin/wholesale-price-lists', { name: 'Tạm', valid_from: '2026-01-01' });
    const c = await e.master.post('/admin/wholesale-customers', {
      name: 'Khách lưu trữ',
      price_list_id: pl.body.id as string,
      phone: '0987 000 111',
    });
    const id = c.body.id as string;
    expect((await e.master.patch(`/admin/wholesale-customers/${id}`, { version: 0, archived: true })).status).toBe(200);
    expect(
      (await e.master.patch(`/admin/wholesale-price-lists/${pl.body.id as string}`, { version: 0, archived: true }))
        .status,
    ).toBe(200);
    expect(err(await e.master.patch(`/admin/wholesale-customers/${id}`, { version: 1, archived: false }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    const un = await e.master.patch(`/admin/wholesale-customers/${id}`, {
      version: 1,
      archived: false,
      price_list_id: null,
    });
    expect(un.status).toBe(200);

    // còn nợ ⇒ không lưu trữ; lọc khách còn nợ hiện cả khách đã lưu trữ
    await e.db.q(`ALTER TABLE core.wholesale_customers DISABLE TRIGGER USER`);
    await e.db.q(`UPDATE core.wholesale_customers SET balance_amount = 50000 WHERE id = $1`, [id]);
    await e.db.q(`ALTER TABLE core.wholesale_customers ENABLE TRIGGER USER`);
    expect(err(await e.master.patch(`/admin/wholesale-customers/${id}`, { version: 2, archived: true }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    const debt = await e.master.get('/admin/wholesale-customers?with_debt=true');
    expect(debt.body.items.map((x: { id: string }) => x.id)).toEqual([id]);

    // bản mã gắn đúng dòng: chép sang khách khác ⇒ giải mã lỗi; không gian tra cứu khác nhà cung cấp
    const other = await e.master.post('/admin/wholesale-customers', { name: 'Khách khác' });
    await e.db.q(
      `UPDATE core.wholesale_customers o SET phone_enc = s.phone_enc, phone_hash = s.phone_hash
       FROM core.wholesale_customers s WHERE s.id = $1 AND o.id = $2`,
      [id, other.body.id as string],
    );
    expect((await e.master.get(`/admin/wholesale-customers/${other.body.id as string}`)).status).toBe(500);
    const sup = await e.master.post('/admin/suppliers', {
      code: `N${e.hex()}`,
      name: 'x',
      type: 'FARM',
      phone: '0987 000 111',
    });
    const [h] = await e.db.q(
      `SELECT (SELECT phone_hash FROM core.suppliers WHERE id = $1) = (SELECT phone_hash FROM core.wholesale_customers WHERE id = $2) AS same`,
      [sup.body.id as string, id],
    );
    expect(h?.['same']).toBe(false);

    // PATCH bảng giá sai loại giá / dịch vụ; cửa hàng trưởng không sửa được
    const kg = await newSku('WEIGHT');
    const svc = await newSku('SERVICE');
    const p2 = await e.master.post('/admin/wholesale-price-lists', { name: 'P2', valid_from: '2026-01-01' });
    for (const items of [[{ sku_id: kg.id, price_per_unit: 1000 }], [{ sku_id: svc.id, price_per_unit: 1000 }]])
      expect(
        err(await e.master.patch(`/admin/wholesale-price-lists/${p2.body.id as string}`, { version: 0, items })),
      ).toEqual([400, 'INVALID_REQUEST']);
    const sm = await e.storeManager();
    expect(err(await sm.patch(`/admin/wholesale-customers/${id}`, { version: 2, name: 'y' }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    expect(
      err(await sm.patch(`/admin/wholesale-price-lists/${p2.body.id as string}`, { version: 0, name: 'y' })),
    ).toEqual([403, 'ACTION_FORBIDDEN']);
  });
});
