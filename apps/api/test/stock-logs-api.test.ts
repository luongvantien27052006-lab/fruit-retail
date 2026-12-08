import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AdminEnv, type Client, startAdminEnv } from './helpers/admin-env';
import { schemaErrors } from './helpers/contract';

// CP06 lát 5 — phiếu hủy hàng (§5.9, T22) + phiếu dùng nội bộ (§21.3.4) + ảnh chứng từ.
type Log = {
  id: string;
  code: string;
  version: number;
  status: string;
  total_value: number | null;
  photos: { file_id: string; line_id: string | null }[];
  lines: { id: string; qty_g: number; value_amount: number | null }[];
};

describe('Hủy hàng + dùng nội bộ (CP06 lát 5)', () => {
  let e: AdminEnv;
  let sm: Client & { storeId: string; userId: string };
  let sm2: Client & { storeId: string; userId: string };
  let shelf: string;
  let supplier: string;
  let cat: string;
  const err = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];

  beforeAll(async () => {
    e = await startAdminEnv();
    supplier = randomUUID();
    await e.db.q(`INSERT INTO core.suppliers (id, code, name, type) VALUES ($1, $2, 'Vườn', 'FARM')`, [
      supplier,
      `N${e.hex()}`,
    ]);
    cat = randomUUID();
    await e.db.q(`INSERT INTO core.categories (id, name) VALUES ($1, $2)`, [cat, `DM ${e.hex()}`]);
    sm = await e.storeManager();
    // cửa hàng trưởng thứ hai của CÙNG cửa hàng (người duyệt ≠ người tạo)
    sm2 = await e.storeManager({ storeId: sm.storeId });
    shelf = randomUUID();
    await e.db.q(`INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'SHELF', 'KE', 'Kệ')`, [
      shelf,
      sm.storeId,
    ]);
  }, 300_000);
  afterAll(async () => {
    await e?.close();
  });

  async function sku(name: string) {
    const prod = randomUUID();
    await e.db.q(`INSERT INTO core.products (id, category_id, name) VALUES ($1, $2, $3)`, [prod, cat, name]);
    const id = randomUUID();
    await e.db.q(
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type, shelf_life_days) VALUES ($1, $2, $3, $4, 'WEIGHT', 10)`,
      [id, prod, `S-${e.hex()}`, name],
    );
    return id;
  }
  async function stock(skuId: string, g: number, perKg: number | null, sup = supplier) {
    const r = await e.master.post('/admin/receipts', {
      supplier_id: sup,
      location_id: shelf,
      lines: [{ sku_id: skuId, containers: 0, gross_g: g, ...(perKg != null ? { invoice_price_per_kg: perKg } : {}) }],
    });
    const d = await e.master.post(`/admin/receipts/${r.body.id as string}/complete`, { version: r.body.version });
    expect(d.status).toBe(200);
    return (d.body as { lines: { batch: { id: string } }[] }).lines[0]?.batch.id as string;
  }
  const bal = async (batch: string) =>
    Number(
      (
        await e.db.q(`SELECT on_hand_g::int AS g FROM core.stock_balances WHERE location_id = $1 AND batch_id = $2`, [
          shelf,
          batch,
        ])
      )[0]?.['g'] ?? 0,
    );
  /** ảnh đã hoàn tất (giả lập presign → complete) */
  async function photo(owner: string, o: { ageH?: number; kind?: string; dupOf?: string } = {}) {
    const id = randomUUID();
    const sha = randomBytes(32);
    await e.db.q(
      `INSERT INTO core.files (id, kind, mime, storage_key, final_key, declared_bytes, declared_sha256, bytes, sha256, status,
                               capture_source, captured_at, created_by, completed_at, duplicate_of_id)
       VALUES ($1, $2, 'image/jpeg', $3, $4, 100, $5, 100, $5, 'READY', 'CAMERA', now() - make_interval(hours => $6), $7, now(), $8)`,
      [id, o.kind ?? 'PHOTO_SPOILAGE', `files/t/${id}`, `final/t/${id}`, sha, o.ageH ?? 0, owner, o.dupOf ?? null],
    );
    return id;
  }
  /** giá trị (giá vốn × lượng) chỉ người xem được giá nhập thấy ⇒ đọc qua Master */
  const asMaster = async (kind: 'spoilages' | 'internal-uses', id: string) =>
    ok(await e.master.get(`/admin/${kind}/${id}`));
  const ledgerOk = async () => expect(await e.db.q('SELECT * FROM core.stock_reconcile()')).toEqual([]);
  /** cùng truy vấn cảnh báo pendingSpoilage của lệnh đối soát */
  const pending = async () =>
    (
      await e.db.q(
        `SELECT s.code FROM core.spoilage_logs s JOIN core.stocktakes k ON k.id = s.stocktake_id
          WHERE k.status = 'COMPLETED' AND s.status <> 'COMPLETED'`,
      )
    ).map((x) => x['code']);
  const ok = (r: { status: number; body: unknown }, status = 200) => {
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    expect(schemaErrors('StockLog', r.body)).toEqual([]);
    return r.body as Log;
  };

  it('T22: phiếu hủy 2.000.000đ, cửa hàng trưởng hạn mức 1.000.000đ ⇒ chờ Master duyệt; ảnh bắt buộc; Master hủy ⇒ đảo', async () => {
    const durian = await sku('Sầu riêng');
    const b = await stock(durian, 10000, 400000);
    let s = ok(
      await sm.post('/admin/spoilages', {
        location_id: shelf,
        reason_code: 'ROTTEN',
        lines: [{ batch_id: b, qty_g: 5000 }],
      }),
      201,
    );
    expect(s.code).toMatch(/^HH\d{6}-\d+$/);
    // chưa có ảnh ⇒ không gửi được
    expect(err(await sm.post(`/admin/spoilages/${s.id}/submit`, { version: s.version }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    // ảnh của người khác / ảnh cũ / ảnh trùng / sai loại ⇒ từ chối
    const others = await photo(sm2.userId);
    expect(err(await sm.post(`/admin/spoilages/${s.id}/photos`, { version: s.version, file_id: others }))).toEqual([
      404,
      'RESOURCE_NOT_FOUND',
    ]);
    const old = await photo(sm.userId, { ageH: 72 });
    expect(err(await sm.post(`/admin/spoilages/${s.id}/photos`, { version: s.version, file_id: old }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    const dup = await photo(sm.userId, { dupOf: old });
    expect(err(await sm.post(`/admin/spoilages/${s.id}/photos`, { version: s.version, file_id: dup }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    const receipt = await photo(sm.userId, { kind: 'PHOTO_RECEIPT' });
    expect(err(await sm.post(`/admin/spoilages/${s.id}/photos`, { version: s.version, file_id: receipt }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    const pic = await photo(sm.userId);
    s = ok(
      await sm.post(`/admin/spoilages/${s.id}/photos`, { version: s.version, file_id: pic, line_id: s.lines[0]?.id }),
    );
    expect(s.photos).toEqual([expect.objectContaining({ file_id: pic, line_id: s.lines[0]?.id })]);
    s = ok(await sm.post(`/admin/spoilages/${s.id}/submit`, { version: s.version }));
    // cửa hàng trưởng không thấy giá trị (chia lượng ra giá nhập); Master thấy
    expect(s).toMatchObject({ status: 'PENDING_APPROVAL', can_see_value: false, total_value: null });
    expect(s.lines.every((l) => l.value_amount === null)).toBe(true);
    expect(await asMaster('spoilages', s.id)).toMatchObject({ can_see_value: true, total_value: 2000000 });
    // người tạo không tự duyệt; cửa hàng trưởng khác vượt hạn mức; Master duyệt
    expect(err(await sm.post(`/admin/spoilages/${s.id}/approve`, { version: s.version }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    const over = await sm2.post(`/admin/spoilages/${s.id}/approve`, { version: s.version });
    expect(err(over)).toEqual([403, 'ACTION_FORBIDDEN']);
    // lỗi vượt hạn mức không trả giá trị cho người không được xem giá nhập
    expect(JSON.stringify(over.body)).not.toContain('2000000');
    expect(await bal(b)).toBe(10000);
    s = ok(await e.master.post(`/admin/spoilages/${s.id}/approve`, { version: s.version }));
    expect(s.status).toBe('COMPLETED');
    expect(await bal(b)).toBe(5000);
    expect(
      await e.db.q(
        `SELECT qty_g::int AS g, cost_amount::int AS v, reason_code FROM core.stock_movements WHERE source_id = $1`,
        [s.id],
      ),
    ).toEqual([{ g: -5000, v: -2000000, reason_code: 'ROTTEN' }]);
    // ảnh đã gắn chứng từ không gắn lại được ở phiếu khác
    const s2 = ok(
      await sm.post('/admin/spoilages', {
        location_id: shelf,
        reason_code: 'ROTTEN',
        lines: [{ batch_id: b, qty_g: 100 }],
      }),
      201,
    );
    expect(err(await sm.post(`/admin/spoilages/${s2.id}/photos`, { version: s2.version, file_id: pic }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    // hủy phiếu đã hoàn thành: chỉ Master
    expect(err(await sm.post(`/admin/spoilages/${s.id}/cancel`, { version: s.version, reason: 'Nhầm lô' }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    ok(await e.master.post(`/admin/spoilages/${s.id}/cancel`, { version: s.version, reason: 'Nhầm lô' }));
    expect(await bal(b)).toBe(10000);
    await ledgerOk();
  });

  it('trong hạn mức: cửa hàng trưởng khác duyệt; hai phiếu cùng lô vượt tồn ⇒ phiếu thứ hai không duyệt được', async () => {
    const lime = await sku('Chanh');
    const b = await stock(lime, 4000, 30000);
    const mk = async () => {
      let s = ok(
        await sm.post('/admin/spoilages', {
          location_id: shelf,
          reason_code: 'OVERRIPE',
          lines: [{ batch_id: b, qty_g: 3000 }],
        }),
        201,
      );
      s = ok(await sm.post(`/admin/spoilages/${s.id}/photos`, { version: s.version, file_id: await photo(sm.userId) }));
      return ok(await sm.post(`/admin/spoilages/${s.id}/submit`, { version: s.version }));
    };
    const a = await mk();
    const c = await mk();
    expect((await asMaster('spoilages', a.id)).total_value).toBe(90000);
    ok(await sm2.post(`/admin/spoilages/${a.id}/approve`, { version: a.version }));
    expect(await bal(b)).toBe(1000);
    expect(err(await sm2.post(`/admin/spoilages/${c.id}/approve`, { version: c.version }))).toEqual([
      422,
      'STOCK_INSUFFICIENT',
    ]);
    // trả về ⇒ sửa lượng ⇒ gửi lại ⇒ duyệt
    const rj = ok(await sm2.post(`/admin/spoilages/${c.id}/reject`, { version: c.version, reason: 'Sửa lượng' }));
    const up = ok(
      await sm.patch(`/admin/spoilages/${c.id}/lines/${rj.lines[0]?.id}`, { version: rj.version, qty_g: 1000 }),
    );
    const sub = ok(await sm.post(`/admin/spoilages/${c.id}/submit`, { version: up.version }));
    ok(await sm2.post(`/admin/spoilages/${c.id}/approve`, { version: sub.version }));
    expect(await bal(b)).toBe(0);
  });

  it('dùng nội bộ: biếu tặng cần người nhận; ảnh tùy chọn; phát sinh INTERNAL_USE', async () => {
    const orange = await sku('Cam');
    const b = await stock(orange, 6000, 50000);
    expect(
      err(
        await sm.post('/admin/internal-uses', {
          location_id: shelf,
          purpose: 'PARTNER_GIFT',
          lines: [{ batch_id: b, qty_g: 2000 }],
        }),
      ),
    ).toEqual([400, 'INVALID_REQUEST']);
    let u = ok(
      await sm.post('/admin/internal-uses', {
        location_id: shelf,
        purpose: 'PARTNER_GIFT',
        recipient: 'Công ty Ánh Dương',
        lines: [{ batch_id: b, qty_g: 2000 }],
      }),
      201,
    );
    expect(u.code).toMatch(/^XD\d{6}-\d+$/);
    u = ok(await sm.post(`/admin/internal-uses/${u.id}/submit`, { version: u.version }));
    expect(u).toMatchObject({ status: 'PENDING_APPROVAL', total_value: null });
    expect((await asMaster('internal-uses', u.id)).total_value).toBe(100000);
    u = ok(await sm2.post(`/admin/internal-uses/${u.id}/approve`, { version: u.version }));
    expect(await bal(b)).toBe(4000);
    expect(
      await e.db.q(`SELECT movement_type::text AS t, qty_g::int AS g FROM core.stock_movements WHERE source_id = $1`, [
        u.id,
      ]),
    ).toEqual([{ t: 'INTERNAL_USE', g: -2000 }]);
  });

  it('phiếu hủy sinh từ kiểm kê: không sửa trực tiếp; gửi sau khi phiếu kiểm hoàn thành; đối soát hết cảnh báo', async () => {
    const guava = await sku('Ổi');
    const b = await stock(guava, 5000, 20000);
    let st = (await sm.post('/admin/stocktakes', { location_id: shelf, sku_ids: [guava] })).body as {
      id: string;
      version: number;
      lines: { id: string }[];
      spoilages: { id: string }[];
    };
    st = (
      await sm.post(`/admin/stocktakes/${st.id}/lines/${st.lines[0]?.id}/spoil`, {
        version: st.version,
        qty_g: 500,
        reason_code: 'DAMAGED_TRANSPORT',
      })
    ).body as typeof st;
    const spId = st.spoilages[0]?.id as string;
    let sp = ok(await sm.get(`/admin/spoilages/${spId}`));
    expect(
      err(await sm.patch(`/admin/spoilages/${spId}/lines/${sp.lines[0]?.id}`, { version: sp.version, qty_g: 100 })),
    ).toEqual([409, 'INVALID_STATE_TRANSITION']);
    expect(err(await sm.delete(`/admin/spoilages/${spId}`))).toEqual([409, 'INVALID_STATE_TRANSITION']);
    // ảnh gắn được; gửi khi phiếu kiểm còn tạm ⇒ chặn
    sp = ok(await sm.post(`/admin/spoilages/${spId}/photos`, { version: sp.version, file_id: await photo(sm.userId) }));
    expect(err(await sm.post(`/admin/spoilages/${spId}/submit`, { version: sp.version }))).toEqual([
      409,
      'INVALID_STATE_TRANSITION',
    ]);
    // đếm 4.500 (khớp sau khi tách 500 hủy) ⇒ phiếu kiểm hoàn thành; đối soát cảnh báo phiếu hủy còn treo
    st = (
      await sm.patch(`/admin/stocktakes/${st.id}/lines/${st.lines[0]?.id}`, { version: st.version, counted_g: 4500 })
    ).body as typeof st;
    expect((await sm.post(`/admin/stocktakes/${st.id}/submit`, { version: st.version })).body.status).toBe('COMPLETED');
    expect(await pending()).toContain(sp.code);
    sp = ok(await sm.post(`/admin/spoilages/${spId}/submit`, { version: sp.version }));
    ok(await sm2.post(`/admin/spoilages/${spId}/approve`, { version: sp.version }));
    expect(await bal(b)).toBe(4500);
    await ledgerOk();
    expect(await pending()).not.toContain(sp.code);
  });

  it('phiếu hủy sinh từ kiểm kê: phiếu kiểm hoàn thành ⇒ không xóa (sổ sẽ thừa); Master hủy phiếu kiểm ⇒ xóa được, có nhật ký', async () => {
    const kiwi = await sku('Kiwi');
    const b = await stock(kiwi, 3000, 20000);
    let st = (await sm.post('/admin/stocktakes', { location_id: shelf, sku_ids: [kiwi] })).body as {
      id: string;
      version: number;
      lines: { id: string }[];
      spoilages: { id: string }[];
    };
    st = (
      await sm.post(`/admin/stocktakes/${st.id}/lines/${st.lines[0]?.id}/spoil`, {
        version: st.version,
        qty_g: 300,
        reason_code: 'DAMAGED_TRANSPORT',
      })
    ).body as typeof st;
    const spId = st.spoilages[0]?.id as string;
    st = (
      await sm.patch(`/admin/stocktakes/${st.id}/lines/${st.lines[0]?.id}`, { version: st.version, counted_g: 2700 })
    ).body as typeof st;
    expect((await sm.post(`/admin/stocktakes/${st.id}/submit`, { version: st.version })).body.status).toBe('COMPLETED');
    const sp = ok(await sm.get(`/admin/spoilages/${spId}`));
    expect(
      err(await sm.patch(`/admin/spoilages/${spId}/lines/${sp.lines[0]?.id}`, { version: sp.version, qty_g: 100 })),
    ).toEqual([409, 'INVALID_STATE_TRANSITION']);
    expect(err(await sm.delete(`/admin/spoilages/${spId}`))).toEqual([409, 'INVALID_STATE_TRANSITION']);
    const done = await e.master.get(`/admin/stocktakes/${st.id}`);
    expect(
      (
        await e.master.post(`/admin/stocktakes/${st.id}/cancel`, {
          version: done.body.version,
          reason: 'Kiểm sai vị trí',
        })
      ).body.status,
    ).toBe('CANCELLED');
    expect(
      err(await sm.patch(`/admin/spoilages/${spId}/lines/${sp.lines[0]?.id}`, { version: sp.version, qty_g: 100 })),
    ).toEqual([409, 'INVALID_STATE_TRANSITION']);
    expect((await sm.delete(`/admin/spoilages/${spId}`)).status).toBe(200);
    expect((await sm.get(`/admin/spoilages/${spId}`)).status).toBe(404);
    const audit = await e.db.q(
      `SELECT after->>'stocktake' AS st FROM audit.logs WHERE action = 'spoilage.delete' AND resource_id = $1`,
      [spId],
    );
    expect(audit[0]?.['st']).toMatch(/^KK/);
    expect(await bal(b)).toBe(3000);
    await ledgerOk();
  });

  /** phiếu hủy đã gắn ảnh của người tạo, chưa gửi */
  async function draft(c: Client & { userId: string }, b: string, g: number) {
    const s = ok(
      await c.post('/admin/spoilages', {
        location_id: shelf,
        reason_code: 'ROTTEN',
        lines: [{ batch_id: b, qty_g: g }],
      }),
      201,
    );
    return ok(await c.post(`/admin/spoilages/${s.id}/photos`, { version: s.version, file_id: await photo(c.userId) }));
  }

  it('xem ảnh theo chứng từ: người duyệt (không phải người chụp) qua kiểm quyền; cửa hàng khác / ảnh không gắn phiếu ⇒ 404', async () => {
    const plum = await sku('Mận');
    const b = await stock(plum, 1000, 40000);
    const s = await draft(sm, b, 100);
    const fileId = s.photos[0]?.file_id as string;
    const url = (c: Client, f = fileId) => c.get(`/admin/spoilages/${s.id}/photos/${f}/download-url`);
    // môi trường kiểm thử không cấu hình kho file ⇒ đã qua kiểm quyền + liên kết thì dừng ở 503 (ký đường dẫn không cần mạng)
    expect(err(await url(sm2))).toEqual([503, 'CONFIGURATION_NOT_READY']);
    expect(err(await url(e.master))).toEqual([503, 'CONFIGURATION_NOT_READY']);
    const outsider = await e.storeManager();
    expect(err(await url(outsider))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    expect(err(await url(sm2, await photo(sm.userId)))).toEqual([404, 'RESOURCE_NOT_FOUND']);
  });

  it('lát 7b: phiếu hủy tạm "lỗi từ nhà cung cấp" ⇒ phiếu trả tạm cùng lô / lượng, ảnh chuyển sang, phiếu hủy bị xóa', async () => {
    const pear = await sku('Lê');
    const b = await stock(pear, 3000, 30000);
    const mk = async (reason: string) => {
      const s = ok(
        await sm.post('/admin/spoilages', {
          location_id: shelf,
          reason_code: reason,
          note: 'Thối trong thùng',
          lines: [{ batch_id: b, qty_g: 700 }],
        }),
        201,
      );
      return ok(
        await sm.post(`/admin/spoilages/${s.id}/photos`, { version: s.version, file_id: await photo(sm.userId) }),
      );
    };
    const conv = (c: Client, s: Log) => c.post(`/admin/spoilages/${s.id}/to-supplier-return`, { version: s.version });
    // lý do khác ⇒ 400; cửa hàng trưởng không có quyền lập phiếu trả ⇒ 403
    const rotten = await mk('ROTTEN');
    expect(err(await conv(e.master, rotten))).toEqual([400, 'INVALID_REQUEST']);
    const s = await mk('SUPPLIER_DEFECT');
    expect(err(await conv(sm, s))).toEqual([403, 'ACTION_FORBIDDEN']);
    expect(err(await conv(e.master, { ...s, version: s.version + 5 }))).toEqual([409, 'VERSION_CONFLICT']);
    const r = await conv(e.master, s);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ret = (
      r.body as {
        supplier_return: {
          id: string;
          code: string;
          status: string;
          supplier: { id: string };
          reason: string;
          lines: { batch: { id: string }; qty_g: number }[];
        };
      }
    ).supplier_return;
    expect(ret).toMatchObject({ status: 'DRAFT', supplier: { id: supplier } });
    expect(ret.reason).toBe(`Hàng lỗi từ phiếu hủy ${s.code}: Thối trong thùng`);
    expect(ret.lines.map((l) => [l.batch.id, l.qty_g])).toEqual([[b, 700]]);
    expect((await sm.get(`/admin/spoilages/${s.id}`)).status).toBe(404);
    const links = await e.db.q(`SELECT owner_type, owner_id FROM core.file_links WHERE file_id = $1`, [
      s.photos[0]?.file_id,
    ]);
    expect(links).toEqual([{ owner_type: 'supplier_return', owner_id: ret.id }]);
    const audit = await e.db.q(
      `SELECT after->>'supplier_return' AS ret FROM audit.logs WHERE action = 'spoilage.to_supplier_return' AND resource_id = $1`,
      [s.id],
    );
    expect(audit[0]?.['ret']).toBe(ret.code);
    // phiếu trả hiện ảnh hàng lỗi; người xem được phiếu trả tải được ảnh, cửa hàng khác không
    const det = await e.master.get(`/admin/supplier-returns/${ret.id}`);
    expect(schemaErrors('SupplierReturn', det.body)).toEqual([]);
    expect((det.body as { photos: { file_id: string }[] }).photos.map((x) => x.file_id)).toEqual([
      s.photos[0]?.file_id,
    ]);
    const purl = (c: Client) => c.get(`/admin/supplier-returns/${ret.id}/photos/${s.photos[0]?.file_id}/download-url`);
    expect(err(await purl(sm))).toEqual([503, 'CONFIGURATION_NOT_READY']);
    expect(err(await purl(await e.storeManager()))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    expect(await bal(b)).toBe(3000); // phiếu tạm chưa trừ tồn; hoàn thành phiếu trả mới trừ
    // phiếu đang chờ duyệt ⇒ không chuyển (người duyệt trả về trước)
    const pend = await mk('SUPPLIER_DEFECT');
    const sub = ok(await sm.post(`/admin/spoilages/${pend.id}/submit`, { version: pend.version }));
    expect(err(await conv(e.master, sub))).toEqual([409, 'INVALID_STATE_TRANSITION']);
    await ledgerOk();
  });

  it('lát 7b: nhiều nhà cung cấp ⇒ 400; ảnh dòng cũng chuyển lên phiếu trả; ảnh không thuộc phiếu trả ⇒ 404', async () => {
    const plum = await sku('Mận');
    const b1 = await stock(plum, 2000, 20000);
    const other = randomUUID();
    await e.db.q(`INSERT INTO core.suppliers (id, code, name, type) VALUES ($1, $2, 'Vườn khác', 'FARM')`, [
      other,
      `N${e.hex()}`,
    ]);
    const b2 = await stock(plum, 2000, 20000, other);
    const conv = (s: Log) => e.master.post(`/admin/spoilages/${s.id}/to-supplier-return`, { version: s.version });
    const mixed = ok(
      await sm.post('/admin/spoilages', {
        location_id: shelf,
        reason_code: 'SUPPLIER_DEFECT',
        lines: [
          { batch_id: b1, qty_g: 100 },
          { batch_id: b2, qty_g: 100 },
        ],
      }),
      201,
    );
    expect(err(await conv(mixed))).toEqual([400, 'INVALID_REQUEST']);
    expect((await sm.get(`/admin/spoilages/${mixed.id}`)).status).toBe(200); // không đổi gì

    // một nhà cung cấp, ảnh cả phiếu + ảnh dòng
    let s = ok(
      await sm.post('/admin/spoilages', {
        location_id: shelf,
        reason_code: 'SUPPLIER_DEFECT',
        lines: [{ batch_id: b2, qty_g: 250 }],
      }),
      201,
    );
    const head = await photo(sm.userId);
    const line = await photo(sm.userId);
    s = ok(await sm.post(`/admin/spoilages/${s.id}/photos`, { version: s.version, file_id: head }));
    s = ok(
      await sm.post(`/admin/spoilages/${s.id}/photos`, { version: s.version, file_id: line, line_id: s.lines[0]?.id }),
    );
    const r = await conv(s);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ret = (r.body as { spoilage_id: string; supplier_return: { id: string; supplier: { id: string } } })
      .supplier_return;
    expect((r.body as { spoilage_id: string }).spoilage_id).toBe(s.id);
    expect(schemaErrors('SupplierReturn', ret)).toEqual([]);
    expect(ret.supplier.id).toBe(other);
    const links = await e.db.q(
      `SELECT file_id, owner_type, owner_id, role FROM core.file_links WHERE file_id = ANY($1::uuid[]) ORDER BY file_id`,
      [[head, line]],
    );
    expect(links).toEqual(
      [head, line].sort().map((f) => ({ file_id: f, owner_type: 'supplier_return', owner_id: ret.id, role: 'GOODS' })),
    );
    const det = (await e.master.get(`/admin/supplier-returns/${ret.id}`)).body as {
      photos: { file_id: string; line_id: string | null }[];
    };
    expect(det.photos.map((x) => [x.file_id, x.line_id]).sort()).toEqual([head, line].sort().map((f) => [f, null]));
    // ảnh thật nhưng gắn phiếu khác (phiếu hủy còn lại) ⇒ 404 dù đúng id phiếu trả
    const foreign = await photo(sm.userId);
    ok(await sm.post(`/admin/spoilages/${mixed.id}/photos`, { version: mixed.version, file_id: foreign }));
    expect(err(await e.master.get(`/admin/supplier-returns/${ret.id}/photos/${foreign}/download-url`))).toEqual([
      404,
      'RESOURCE_NOT_FOUND',
    ]);
    await ledgerOk();
  });

  it('bốn mắt: người duyệt không sửa / gắn ảnh / gửi phiếu của người khác; lập phiếu không dò được tồn (vượt tồn chỉ chặn lúc duyệt)', async () => {
    const kiwi = await sku('Kiwi');
    const b = await stock(kiwi, 2000, 50000);
    let s = await draft(sm, b, 100);
    expect(
      err(await sm2.patch(`/admin/spoilages/${s.id}/lines/${s.lines[0]?.id}`, { version: s.version, qty_g: 1900 })),
    ).toEqual([403, 'ACTION_FORBIDDEN']);
    expect(
      err(await sm2.post(`/admin/spoilages/${s.id}/photos`, { version: s.version, file_id: await photo(sm2.userId) })),
    ).toEqual([403, 'ACTION_FORBIDDEN']);
    expect(err(await sm2.post(`/admin/spoilages/${s.id}/submit`, { version: s.version }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    expect(err(await sm2.patch(`/admin/spoilages/${s.id}`, { version: s.version, note: 'x' }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    // lượng vượt tồn: lập / sửa được (không lộ tồn), duyệt bị chặn
    s = ok(await sm.patch(`/admin/spoilages/${s.id}/lines/${s.lines[0]?.id}`, { version: s.version, qty_g: 99999 }));
    s = ok(await sm.post(`/admin/spoilages/${s.id}/submit`, { version: s.version }));
    expect(err(await sm2.post(`/admin/spoilages/${s.id}/approve`, { version: s.version }))).toEqual([
      422,
      'STOCK_INSUFFICIENT',
    ]);
    // chờ duyệt: gỡ ảnh bị chặn; trả về rồi người tạo gỡ được
    const fid = s.photos[0]?.file_id as string;
    expect(err(await sm.delete(`/admin/spoilages/${s.id}/photos/${fid}?version=${s.version}`))).toEqual([
      409,
      'INVALID_STATE_TRANSITION',
    ]);
    s = ok(await sm2.post(`/admin/spoilages/${s.id}/reject`, { version: s.version, reason: 'Sửa lượng' }));
    s = ok(await sm.delete(`/admin/spoilages/${s.id}/photos/${fid}?version=${s.version}`));
    expect(s.photos).toEqual([]);
    // người duyệt xóa được phiếu tạm (kèm dòng)
    expect((await sm2.delete(`/admin/spoilages/${s.id}`)).body).toEqual({ id: s.id, deleted: true });
    expect(await bal(b)).toBe(2000);
  });

  it('phiếu hủy lập trước lúc đếm: phiếu kiểm không gửi khi còn mở; duyệt sau lúc đếm ⇒ đếm lại (không trừ hai lần)', async () => {
    const pear = await sku('Lê');
    const b = await stock(pear, 10000, 30000);
    let s = await draft(sm, b, 3000);
    s = ok(await sm.post(`/admin/spoilages/${s.id}/submit`, { version: s.version }));
    let st = (await e.master.post('/admin/stocktakes', { location_id: shelf, sku_ids: [pear] })).body as {
      id: string;
      version: number;
      lines: { id: string }[];
    };
    st = (
      await e.master.patch(`/admin/stocktakes/${st.id}/lines/${st.lines[0]?.id}`, {
        version: st.version,
        counted_g: 7000,
        explanation: 'Đã tách 3 kg hỏng',
      })
    ).body as typeof st;
    // phiếu hủy lập trước lúc đếm còn mở ⇒ phiếu kiểm không gửi được
    const submit = () => e.master.post(`/admin/stocktakes/${st.id}/submit`, { version: st.version });
    expect(err(await submit())).toEqual([409, 'INVALID_STATE_TRANSITION']);
    // duyệt phiếu hủy (tồn 7.000) ⇒ phiếu kiểm vẫn chặn: tồn sổ chụp lúc đếm đã cũ ⇒ đếm lại
    ok(await sm2.post(`/admin/spoilages/${s.id}/approve`, { version: s.version }));
    expect(await bal(b)).toBe(7000);
    expect(err(await submit())).toEqual([409, 'INVALID_STATE_TRANSITION']);
    // đếm lại đúng số cũ: tồn sổ chụp lại đã đổi ⇒ mốc đếm mới
    st = (
      await e.master.patch(`/admin/stocktakes/${st.id}/lines/${st.lines[0]?.id}`, {
        version: st.version,
        counted_g: 7000,
      })
    ).body as typeof st;
    expect((await submit()).body.status).toBe('COMPLETED');
    expect(await bal(b)).toBe(7000); // không trừ hai lần
  });

  it('phiếu hủy lập SAU lúc đếm (hàng đã tách trước lúc đếm) không duyệt được khi phiếu kiểm còn mở', async () => {
    const fig = await sku('Sung');
    const b = await stock(fig, 10000, 30000);
    let st = (await e.master.post('/admin/stocktakes', { location_id: shelf, sku_ids: [fig] })).body as {
      id: string;
      version: number;
      lines: { id: string }[];
    };
    st = (
      await e.master.patch(`/admin/stocktakes/${st.id}/lines/${st.lines[0]?.id}`, {
        version: st.version,
        counted_g: 7000,
        explanation: 'Đã tách 3 kg hỏng',
      })
    ).body as typeof st;
    let s = await draft(sm, b, 3000);
    s = ok(await sm.post(`/admin/spoilages/${s.id}/submit`, { version: s.version }));
    expect(err(await sm2.post(`/admin/spoilages/${s.id}/approve`, { version: s.version }))).toEqual([
      409,
      'INVALID_STATE_TRANSITION',
    ]);
    expect(await bal(b)).toBe(10000);
    // phiếu kiểm xong ⇒ sổ = 7.000 (số đếm); phiếu hủy lập trong lúc đó vẫn không bao giờ duyệt được
    const sub = (await e.master.post(`/admin/stocktakes/${st.id}/submit`, { version: st.version })).body as {
      status: string;
      version: number;
    };
    expect(sub.status).toBe('PENDING_APPROVAL');
    expect((await sm2.post(`/admin/stocktakes/${st.id}/approve`, { version: sub.version })).body.status).toBe(
      'COMPLETED',
    );
    expect(await bal(b)).toBe(7000);
    expect(err(await sm2.post(`/admin/spoilages/${s.id}/approve`, { version: s.version }))).toEqual([
      409,
      'INVALID_STATE_TRANSITION',
    ]);
    expect(await bal(b)).toBe(7000); // không trừ hai lần
    s = ok(await sm2.post(`/admin/spoilages/${s.id}/reject`, { version: s.version, reason: 'Trùng kiểm kê' }));
    expect((await sm.delete(`/admin/spoilages/${s.id}?version=${s.version}`)).status).toBeLessThan(300);
  });

  it('lô chờ giá: tổng giá trị để trống (kể cả gửi lại); cửa hàng trưởng không duyệt, Master duyệt', async () => {
    const plum = await sku('Mận');
    const priced = await stock(plum, 2000, 40000);
    const pending = await stock(plum, 2000, null);
    let s = await draft(sm, priced, 500);
    s = ok(await sm.post(`/admin/spoilages/${s.id}/submit`, { version: s.version }));
    expect((await asMaster('spoilages', s.id)).total_value).toBe(20000);
    s = ok(await sm2.post(`/admin/spoilages/${s.id}/reject`, { version: s.version, reason: 'Thêm lô' }));
    s = ok(await sm.post(`/admin/spoilages/${s.id}/lines`, { version: s.version, batch_id: pending, qty_g: 300 }));
    s = ok(await sm.post(`/admin/spoilages/${s.id}/submit`, { version: s.version }));
    const m = await asMaster('spoilages', s.id);
    expect(m.total_value).toBeNull(); // có lô chờ giá
    expect(m.lines.map((l) => l.value_amount)).toEqual(expect.arrayContaining([20000, null]));
    expect(err(await sm2.post(`/admin/spoilages/${s.id}/approve`, { version: s.version }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    expect(err(await e.master.post(`/admin/spoilages/${s.id}/approve`, { version: s.version - 1 }))).toEqual([
      409,
      'VERSION_CONFLICT',
    ]);
    ok(await e.master.post(`/admin/spoilages/${s.id}/approve`, { version: s.version }));
    expect([await bal(priced), await bal(pending)]).toEqual([1500, 1700]);
  });

  it('dùng nội bộ: không gắn ảnh theo dòng; đổi mục đích cần người nhận; Master hủy đảo; danh sách lọc + phạm vi', async () => {
    const melon = await sku('Dưa');
    const b = await stock(melon, 3000, 20000);
    let u = ok(
      await sm.post('/admin/internal-uses', {
        location_id: shelf,
        purpose: 'DISPLAY',
        lines: [{ batch_id: b, qty_g: 1000 }],
      }),
      201,
    );
    expect(
      err(
        await sm.post(`/admin/internal-uses/${u.id}/photos`, {
          version: u.version,
          file_id: await photo(sm.userId),
          line_id: u.lines[0]?.id,
        }),
      ),
    ).toEqual([400, 'INVALID_REQUEST']);
    expect(err(await sm.patch(`/admin/internal-uses/${u.id}`, { version: u.version, purpose: 'STAFF_USE' }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    u = ok(
      await sm.patch(`/admin/internal-uses/${u.id}`, {
        version: u.version,
        purpose: 'STAFF_USE',
        recipient: 'Tổ bán hàng',
      }),
    );
    u = ok(await sm.post(`/admin/internal-uses/${u.id}/submit`, { version: u.version }));
    u = ok(await sm2.post(`/admin/internal-uses/${u.id}/approve`, { version: u.version }));
    expect(await bal(b)).toBe(2000);
    ok(await e.master.post(`/admin/internal-uses/${u.id}/cancel`, { version: u.version, reason: 'Ghi nhầm' }));
    expect(await bal(b)).toBe(3000);
    await ledgerOk();
    const list = await sm.get(
      `/admin/internal-uses?status=CANCELLED&location_id=${shelf}&q=${u.code.slice(0, 4)}&limit=1`,
    );
    expect(list.status).toBe(200);
    expect(schemaErrors('StockLogList', list.body)).toEqual([]);
    expect((list.body as { items: { id: string }[] }).items.map((x) => x.id)).toEqual([u.id]);
    const other = await e.storeManager();
    expect(err(await other.get(`/admin/internal-uses/${u.id}`))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    expect((await other.get('/admin/internal-uses')).body.items).toEqual([]);
  });
});
