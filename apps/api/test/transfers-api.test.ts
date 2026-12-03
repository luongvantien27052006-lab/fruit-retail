import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AdminEnv, type Client, startAdminEnv } from './helpers/admin-env';
import { schemaErrors } from './helpers/contract';

// CP06 lát 3 — điều chuyển (§5.10, máy trạng thái transfer.json): kho → cửa hàng, ghi qua vị trí "đang vận chuyển" của nơi
// nhận; nhận cân lại, lệch vượt ngưỡng bắt buộc lý do; hủy đảo phát sinh; phạm vi theo nơi xuất / nơi nhận.
type Line = {
  id: string;
  batch: { id: string; code: string; expiry_date: string | null };
  requested_g: number;
  shipped_g: number | null;
  received_g: number | null;
  variance_reason: string | null;
};
type Tr = {
  id: string;
  code: string;
  version: number;
  status: string;
  overdue: boolean;
  lines: Line[];
  photos?: { file_id: string; line_id: string | null }[];
};

describe('Điều chuyển (CP06 lát 3)', () => {
  let e: AdminEnv;
  let sm: Client & { storeId: string; userId: string };
  let other: Client & { storeId: string; userId: string };
  let whLoc: string;
  let shelf: string;
  let grape: string;
  let early: string; // 2 kg, hạn gần
  let late: string; // 10 kg, hạn xa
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
      `INSERT INTO core.skus (id, product_id, sku_code, name, sale_unit_type, shelf_life_days) VALUES ($1, $2, $3, 'Nho xanh', 'WEIGHT', 10)`,
      [grape, prod, `G-${e.hex()}`],
    );
    const day = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
    const receive = async (g: number, expiry: string) => {
      const r = await e.master.post('/admin/receipts', {
        supplier_id: supplier,
        location_id: whLoc,
        lines: [{ sku_id: grape, containers: 0, gross_g: g, invoice_price_per_kg: 30000, expiry_date: expiry }],
      });
      expect(r.status).toBe(201);
      const d = await e.master.post(`/admin/receipts/${r.body.id as string}/complete`, { version: r.body.version });
      expect(d.status).toBe(200);
      return (d.body as { lines: { batch: { id: string } }[] }).lines[0]?.batch.id as string;
    };
    early = await receive(2000, day(3));
    late = await receive(10000, day(8));
    sm = await e.storeManager();
    other = await e.storeManager();
    shelf = randomUUID();
    await q(`INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'SHELF', 'KE', 'Kệ')`, [
      shelf,
      sm.storeId,
    ]);
  }, 300_000);
  afterAll(async () => {
    await e?.close();
  });

  const bal = async (loc: string, batch: string) =>
    Number(
      (
        await e.db.q(`SELECT on_hand_g::int AS g FROM core.stock_balances WHERE location_id = $1 AND batch_id = $2`, [
          loc,
          batch,
        ])
      )[0]?.['g'] ?? 0,
    );
  const transitLoc = async () =>
    (await e.db.q(`SELECT id FROM core.locations WHERE store_id = $1 AND type = 'IN_TRANSIT'`, [sm.storeId]))[0]?.[
      'id'
    ] as string;
  const request = async (g: number, extra: Record<string, unknown> = {}) => {
    const r = await sm.post('/admin/transfers', {
      from_location_id: whLoc,
      to_location_id: shelf,
      lines: [{ sku_id: grape, requested_g: g }],
      ...extra,
    });
    expect(r.status).toBe(201);
    expect(schemaErrors('Transfer', r.body)).toEqual([]);
    return r.body as Tr;
  };
  /** file ảnh READY chụp bằng camera (giả lập luồng tải lên đã hoàn tất) */
  async function photo(owner: string, kind = 'PHOTO_WEIGHT') {
    const id = randomUUID();
    const sha = randomBytes(32);
    await e.db.q(
      `INSERT INTO core.files (id, kind, mime, storage_key, final_key, declared_bytes, declared_sha256, bytes, sha256, status,
                               capture_source, captured_at, created_by, completed_at)
       VALUES ($1, $2, 'image/jpeg', $3, $4, 100, $5, 100, $5, 'READY', 'CAMERA', now(), $6, now())`,
      [id, kind, `files/t/${id}`, `final/t/${id}`, sha, owner],
    );
    return id;
  }
  const attach = async (c: Client, t: { id: string; version: number }, fileId: string, lineId?: string) =>
    c.post(`/admin/transfers/${t.id}/photos`, {
      version: t.version,
      file_id: fileId,
      ...(lineId ? { line_id: lineId } : {}),
    });
  const pickAndShip = async (t: Tr) => {
    const p = await e.master.post(`/admin/transfers/${t.id}/start-picking`, { version: t.version });
    expect(p.status).toBe(200);
    const s = await e.master.post(`/admin/transfers/${t.id}/ship`, { version: p.body.version });
    expect(s.status).toBe(200);
    expect(schemaErrors('Transfer', s.body)).toEqual([]);
    return s.body as Tr;
  };

  it('vòng đời: yêu cầu (chọn lô theo hạn dùng, tách dòng) → soạn → xuất → nhận có lệch → đóng; sổ kho khớp', async () => {
    const t = await request(3000);
    expect(t.code).toMatch(/^CK\d{6}-\d+$/);
    expect(t.status).toBe('DRAFT');
    expect(t.lines.map((l) => [l.batch.id, l.requested_g])).toEqual([
      [early, 2000],
      [late, 1000],
    ]);
    // cửa hàng không có quyền xuất
    expect(err(await sm.post(`/admin/transfers/${t.id}/start-picking`, { version: t.version }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    const shipped = await pickAndShip(t);
    expect(shipped.status).toBe('IN_TRANSIT');
    expect(shipped.overdue).toBe(false);
    expect(shipped.lines.map((l) => l.shipped_g)).toEqual([2000, 1000]);
    const transit = await transitLoc();
    expect([await bal(whLoc, early), await bal(whLoc, late)]).toEqual([0, 9000]);
    expect([await bal(transit, early), await bal(transit, late)]).toEqual([2000, 1000]);

    const [a, b] = shipped.lines as [Line, Line];
    // dòng b lệch 150 g / 1000 g = 15% > 10% ⇒ thiếu lý do bị chặn
    const bad = await sm.post(`/admin/transfers/${t.id}/receive`, {
      version: shipped.version,
      lines: [
        { line_id: a.id, received_g: 1990 },
        { line_id: b.id, received_g: 850 },
      ],
    });
    expect(err(bad)).toEqual([400, 'INVALID_REQUEST']);
    // có lý do nhưng chưa có ảnh ⇒ vẫn chặn (lệch vượt 10% bắt buộc ảnh)
    const noPic = await sm.post(`/admin/transfers/${t.id}/receive`, {
      version: shipped.version,
      lines: [
        { line_id: a.id, received_g: 1800 },
        { line_id: b.id, received_g: 850, variance_reason: 'Dập khi bốc xếp' },
      ],
    });
    expect([...err(noPic), (noPic.body as { details?: { field?: string } }).details?.field]).toEqual([
      400,
      'INVALID_REQUEST',
      'photos',
    ]);
    const pic = await attach(sm, shipped, await photo(sm.userId), b.id);
    expect(pic.status, JSON.stringify(pic.body)).toBe(200);
    expect(schemaErrors('Transfer', pic.body)).toEqual([]);
    const withPic = pic.body as Tr;
    expect(withPic.photos?.map((x) => x.line_id)).toEqual([b.id]);
    // xem ảnh theo phiếu: Master qua kiểm quyền (503 = chưa cấu hình kho file trong môi trường kiểm thử); cửa hàng khác ⇒ 404
    const fid = withPic.photos?.[0]?.file_id as string;
    expect(err(await e.master.get(`/admin/transfers/${t.id}/photos/${fid}/download-url`))).toEqual([
      503,
      'CONFIGURATION_NOT_READY',
    ]);
    expect(err(await other.get(`/admin/transfers/${t.id}/photos/${fid}/download-url`))).toEqual([
      404,
      'RESOURCE_NOT_FOUND',
    ]);
    // thiếu một dòng ⇒ chặn
    expect(
      err(
        await sm.post(`/admin/transfers/${t.id}/receive`, {
          version: withPic.version,
          lines: [{ line_id: a.id, received_g: 2000 }],
        }),
      ),
    ).toEqual([400, 'INVALID_REQUEST']);
    const got = await sm.post(`/admin/transfers/${t.id}/receive`, {
      version: withPic.version,
      lines: [
        { line_id: a.id, received_g: 1800 }, // lệch 200 g / 2000 g = đúng 10% — chưa VƯỢT ngưỡng, không cần lý do
        { line_id: b.id, received_g: 850, variance_reason: 'Dập khi bốc xếp' },
      ],
    });
    expect(got.status).toBe(200);
    expect(schemaErrors('Transfer', got.body)).toEqual([]);
    const rec = got.body as Tr;
    expect(rec.status).toBe('RECEIVED');
    expect(rec.lines.map((l) => [l.received_g, l.variance_reason])).toEqual([
      [1800, null],
      [850, 'Dập khi bốc xếp'],
    ]);
    expect([await bal(transit, early), await bal(transit, late)]).toEqual([0, 0]);
    expect([await bal(shelf, early), await bal(shelf, late)]).toEqual([1800, 850]);
    const variance = await e.db.q(
      `SELECT qty_g::int AS g, reason_code FROM core.stock_movements
        WHERE source_id = $1 AND movement_type = 'TRANSFER_VARIANCE' ORDER BY qty_g`,
      [t.id],
    );
    expect(variance).toEqual([
      { g: -200, reason_code: 'TRANSFER_RECEIVE' },
      { g: -150, reason_code: 'TRANSFER_RECEIVE' },
    ]);
    // giá trị theo tỷ lệ: 30.000đ/kg ⇒ 2 kg xuất = 60.000đ
    const out = await e.db.q(
      `SELECT cost_amount::int AS v FROM core.stock_movements
        WHERE source_id = $1 AND movement_type = 'TRANSFER_OUT' AND location_id = $2 AND batch_id = $3`,
      [t.id, whLoc, early],
    );
    expect(out).toEqual([{ v: -60000 }]);

    const closed = await sm.post(`/admin/transfers/${t.id}/close`, { version: rec.version });
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe('CLOSED');
    expect(
      err(await e.master.post(`/admin/transfers/${t.id}/cancel`, { version: closed.body.version, reason: 'Thử hủy' })),
    ).toEqual([409, 'INVALID_STATE_TRANSITION']);
    const audit = await e.db.q(
      `SELECT after->'variance_over_threshold' AS v FROM audit.logs WHERE action = 'transfer.receive' AND resource_id = $1`,
      [t.id],
    );
    expect(audit[0]?.['v']).toEqual([b.batch.code]);
  });

  it('phạm vi: cửa hàng khác không thấy / không sửa phiếu; danh sách lọc theo phạm vi', async () => {
    const t = await request(500);
    expect(err(await other.get(`/admin/transfers/${t.id}`))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    expect(err(await other.patch(`/admin/transfers/${t.id}`, { version: t.version, note: 'x' }))).toEqual([
      404,
      'RESOURCE_NOT_FOUND',
    ]);
    const mine = (await sm.get('/admin/transfers?limit=200')).body as { items: Tr[] };
    expect(schemaErrors('TransferList', mine)).toEqual([]);
    expect(mine.items.some((x) => x.id === t.id)).toBe(true);
    const theirs = (await other.get('/admin/transfers?limit=200')).body as { items: Tr[] };
    expect(theirs.items.some((x) => x.id === t.id)).toBe(false);
    // tạo phiếu giữa hai nơi ngoài phạm vi ⇒ chặn
    const otherShelf = randomUUID();
    await e.db.q(`INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'SHELF', 'KE', 'Kệ')`, [
      otherShelf,
      other.storeId,
    ]);
    expect(err(await sm.post('/admin/transfers', { from_location_id: whLoc, to_location_id: otherShelf }))).toEqual([
      400,
      'INVALID_REQUEST',
    ]);
    // không nhận / xuất qua vị trí "đang vận chuyển"
    expect(
      err(await e.master.post('/admin/transfers', { from_location_id: whLoc, to_location_id: await transitLoc() })),
    ).toEqual([400, 'INVALID_REQUEST']);
    // xóa phiếu tạm: chỉ người tạo
    expect(err(await e.master.delete(`/admin/transfers/${t.id}`))).toEqual([403, 'ACTION_FORBIDDEN']);
    const del = await sm.delete(`/admin/transfers/${t.id}`);
    expect(del.body).toEqual({ id: t.id, deleted: true });
  });

  it('sửa dòng: lượng xuất chỉ khi đang soạn; xuất vượt tồn bị chặn; phiên bản cũ bị chặn', async () => {
    const t = await request(1000);
    const line = t.lines[0] as Line;
    expect(
      err(
        await e.master.patch(`/admin/transfers/${t.id}/lines/${line.id}`, {
          version: t.version,
          line: { shipped_g: 900 },
        }),
      ),
    ).toEqual([400, 'INVALID_REQUEST']);
    const p = (await e.master.post(`/admin/transfers/${t.id}/start-picking`, { version: t.version })).body as Tr;
    const big = await e.master.patch(`/admin/transfers/${t.id}/lines/${line.id}`, {
      version: p.version,
      line: { shipped_g: 99_000 },
    });
    expect(big.status).toBe(200);
    expect(err(await e.master.post(`/admin/transfers/${t.id}/ship`, { version: p.version }))).toEqual([
      409,
      'VERSION_CONFLICT',
    ]);
    expect(err(await e.master.post(`/admin/transfers/${t.id}/ship`, { version: big.body.version }))).toEqual([
      422,
      'STOCK_INSUFFICIENT',
    ]);
    const c = await e.master.post(`/admin/transfers/${t.id}/cancel`, {
      version: big.body.version,
      reason: 'Soạn nhầm',
    });
    expect(c.status).toBe(200);
    expect(c.body.status).toBe('CANCELLED');
  });

  it('hủy khi đang vận chuyển: đảo phát sinh — hàng về nơi xuất; phiếu quá giờ dự kiến hiện "quá hạn"', async () => {
    const before = await bal(whLoc, late);
    const t = await request(700, { expected_at: new Date(Date.now() - 60_000).toISOString() });
    expect(t.lines[0]?.batch.id).toBe(late); // lô hạn gần đã hết ở kho
    const s = await pickAndShip(t);
    expect(s.overdue).toBe(true);
    const od = (await sm.get('/admin/transfers?overdue=true')).body as { items: Tr[] };
    expect(od.items.map((x) => x.id)).toContain(t.id);
    expect(await bal(whLoc, late)).toBe(before - 700);
    expect(err(await sm.post(`/admin/transfers/${t.id}/cancel`, { version: s.version, reason: 'Hủy' }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    const c = await e.master.post(`/admin/transfers/${t.id}/cancel`, { version: s.version, reason: 'Xe hỏng' });
    expect(c.status).toBe(200);
    expect(await bal(whLoc, late)).toBe(before);
    expect(await bal(await transitLoc(), late)).toBe(0);
    const rev = await e.db.q(
      `SELECT count(*)::int AS n FROM core.stock_movements WHERE source_id = $1 AND reversal_of_id IS NOT NULL`,
      [t.id],
    );
    expect(rev[0]?.['n']).toBe(2);
  });

  it('hủy phiếu đã nhận: chỉ Master; hàng đã dùng ở nơi nhận ⇒ chặn; còn nguyên ⇒ đảo toàn bộ; sổ kho khớp', async () => {
    const recv = async () => {
      const s = await pickAndShip(await request(400));
      const r = await sm.post(`/admin/transfers/${s.id}/receive`, {
        version: s.version,
        lines: s.lines.map((l) => ({ line_id: l.id, received_g: l.shipped_g })),
      });
      expect(r.status).toBe(200);
      return r.body as Tr;
    };
    const a = await recv();
    const whBefore = await bal(whLoc, late);
    const shelfBefore = await bal(shelf, late);
    const ok = await e.master.post(`/admin/transfers/${a.id}/cancel`, {
      version: a.version,
      reason: 'Chuyển nhầm cửa hàng',
    });
    expect(ok.status).toBe(200);
    expect(await bal(whLoc, late)).toBe(whBefore + 400);
    expect(await bal(shelf, late)).toBe(shelfBefore - 400);

    const b = await recv();
    // cửa hàng dùng bớt (ghi trực tiếp một phát sinh hủy hàng) ⇒ không hủy được phiếu
    await e.db.q(
      `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, qty_units,
         source_type, source_id, created_by)
       VALUES ($1, current_date, $2, $3, $4, 'SPOILAGE', $5, 0, 'test', $1, $6)`,
      [randomUUID(), shelf, late, grape, -(shelfBefore + 1), e.masterId],
    );
    expect(
      err(await e.master.post(`/admin/transfers/${b.id}/cancel`, { version: b.version, reason: 'Hủy thử' })),
    ).toEqual([409, 'INVALID_STATE_TRANSITION']);
    // sổ kho: tổng phát sinh = số dư ở mọi (vị trí, lô)
    expect(await e.db.q(`SELECT * FROM core.stock_reconcile()`)).toEqual([]);
  });
  it('về kho tổng (vị trí đang vận chuyển của kho tự tạo): nhận thừa không âm tạm; hủy phiếu đã nhận đảo đúng thứ tự', async () => {
    const shelfEarly = await bal(shelf, early);
    const whEarly = await bal(whLoc, early);
    const c = await e.master.post('/admin/transfers', {
      from_location_id: shelf,
      to_location_id: whLoc,
      lines: [{ sku_id: grape, batch_id: early, requested_g: 1000 }],
    });
    expect(c.status).toBe(201);
    const s = await pickAndShip(c.body as Tr);
    const line = s.lines[0] as Line;
    const r = await e.master.post(`/admin/transfers/${s.id}/receive`, {
      version: s.version,
      lines: [{ line_id: line.id, received_g: 1100, variance_reason: 'Cân ở cửa hàng thiếu' }],
    });
    expect(r.status).toBe(200);
    const whTransit = (
      await e.db.q(
        `SELECT l.id FROM core.locations l JOIN core.locations w ON w.warehouse_id = l.warehouse_id
          WHERE w.id = $1 AND l.type = 'IN_TRANSIT'`,
        [whLoc],
      )
    )[0]?.['id'] as string;
    expect(await bal(whTransit, early)).toBe(0);
    expect(await bal(whLoc, early)).toBe(whEarly + 1100);
    expect(await bal(shelf, early)).toBe(shelfEarly - 1000);
    const x = await e.master.post(`/admin/transfers/${s.id}/cancel`, { version: r.body.version, reason: 'Trả nhầm' });
    expect(x.status).toBe(200);
    expect([await bal(whLoc, early), await bal(whTransit, early), await bal(shelf, early)]).toEqual([
      whEarly,
      0,
      shelfEarly,
    ]);
  });

  it('giá lô đổi khi đang vận chuyển: giá trị nhận lấy theo lúc xuất — vị trí đang vận chuyển về 0 cả giá trị', async () => {
    const s = await pickAndShip(await request(1000));
    const batchId = (s.lines[0] as Line).batch.id;
    // sửa giá lô (như /admin/batches/{id}/cost: giá + điều chỉnh giá vốn cùng một giao dịch) — id đều là uuid tự sinh
    await e.db.q(`BEGIN;
      UPDATE core.inventory_batches SET invoice_amount = invoice_amount * 2 WHERE id = '${batchId}';
      INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, qty_units,
        cost_amount, source_type, source_id, reason_code, created_by)
      VALUES ('${randomUUID()}', current_date, '${whLoc}', '${batchId}', '${grape}', 'COST_ADJUST', 0, 0, 300000,
        'batch_cost', '${randomUUID()}', 'COST_CORRECTED', '${e.masterId}');
      COMMIT;`);
    const r = await sm.post(`/admin/transfers/${s.id}/receive`, {
      version: s.version,
      lines: s.lines.map((l) => ({ line_id: l.id, received_g: 950, variance_reason: 'Hao khi vận chuyển' })),
    });
    expect(r.status).toBe(200);
    const v = await e.db.q(
      `SELECT sum(cost_amount)::int AS v FROM core.stock_movements WHERE source_id = $1 AND location_id = $2`,
      [s.id, await transitLoc()],
    );
    expect(v[0]?.['v']).toBe(0);
    const recv = await e.db.q(
      `SELECT cost_amount::int AS v FROM core.stock_movements WHERE source_id = $1 AND location_id = $2`,
      [s.id, shelf],
    );
    expect(recv).toEqual([{ v: 28500 }]); // 30.000đ/kg × 0,95 kg — giá lúc xuất, không phải giá mới
  });
  it('xuất từ cửa hàng chỉ Master — cửa hàng được cấp riêng quyền xuất vẫn bị chặn tạo / soạn / hủy', async () => {
    const sx = await e.storeManager({ grants: ['transfer:ship'] });
    const loc = randomUUID();
    await e.db.q(`INSERT INTO core.locations (id, store_id, type, code, name) VALUES ($1, $2, 'SHELF', 'KE', 'Kệ')`, [
      loc,
      sx.storeId,
    ]);
    expect(err(await sx.post('/admin/transfers', { from_location_id: loc, to_location_id: whLoc }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    // Master tạo phiếu trả từ cửa hàng; cửa hàng vẫn không soạn / hủy được
    const t = await e.master.post('/admin/transfers', { from_location_id: loc, to_location_id: whLoc });
    expect(t.status).toBe(201);
    const id = t.body.id as string;
    expect(err(await sx.post(`/admin/transfers/${id}/start-picking`, { version: t.body.version }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    expect(err(await sx.post(`/admin/transfers/${id}/cancel`, { version: t.body.version, reason: 'Thử hủy' }))).toEqual(
      [403, 'ACTION_FORBIDDEN'],
    );
    expect(err(await sx.patch(`/admin/transfers/${id}`, { version: t.body.version, note: 'Sửa' }))).toEqual([
      403,
      'ACTION_FORBIDDEN',
    ]);
    // phiếu kho → cửa hàng: cửa hàng không đổi nơi xuất thành chính mình
    const r = await request(100);
    expect(
      err(
        await sm.patch(`/admin/transfers/${r.id}`, {
          version: r.version,
          from_location_id: shelf,
          to_location_id: whLoc,
        }),
      ),
    ).toEqual([403, 'ACTION_FORBIDDEN']);
  });
  it('ảnh lệch khi nhận: chỉ khi đang vận chuyển, chỉ nơi nhận, ảnh của chính mình đúng loại; ảnh cả phiếu đủ; gỡ chỉ ảnh mình gắn', async () => {
    const t = await request(400);
    // phiếu tạm ⇒ chưa gắn được
    expect(err(await attach(sm, t, await photo(sm.userId)))).toEqual([409, 'INVALID_STATE_TRANSITION']);
    const sh = await pickAndShip(t);
    const line = sh.lines[0] as Line;
    // cửa hàng khác: không thấy phiếu
    expect(err(await attach(other, sh, await photo(other.userId)))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    // ảnh của người khác ⇒ như không có; sai loại (ảnh chứng từ, không bắt buộc camera) ⇒ chặn
    expect(err(await attach(sm, sh, await photo(other.userId)))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    expect(err(await attach(sm, sh, await photo(sm.userId, 'PHOTO_RECEIPT')))).toEqual([400, 'INVALID_REQUEST']);
    // dòng không thuộc phiếu
    expect(err(await attach(sm, sh, await photo(sm.userId), randomUUID()))).toEqual([404, 'RESOURCE_NOT_FOUND']);
    // ảnh hàng hỏng gắn cho cả phiếu (Master gắn một ảnh nữa — Master có quyền nhận ở mọi nơi)
    const mine = await photo(sm.userId, 'PHOTO_SPOILAGE');
    let cur = (await attach(sm, sh, mine)).body as Tr;
    expect(cur.photos).toEqual([expect.objectContaining({ file_id: mine, line_id: null })]);
    // phiên bản cũ ⇒ xung đột
    expect(err(await attach(sm, sh, await photo(sm.userId)))).toEqual([409, 'VERSION_CONFLICT']);
    // đã gắn ⇒ không gắn lại
    expect(err(await attach(sm, cur, mine))).toEqual([400, 'INVALID_REQUEST']);
    const masters = await photo(e.masterId);
    cur = (await attach(e.master, cur, masters, line.id)).body as Tr;
    expect(cur.photos).toHaveLength(2);
    // gỡ: chỉ ảnh do mình gắn
    expect(err(await sm.delete(`/admin/transfers/${t.id}/photos/${masters}?version=${cur.version}`))).toEqual([
      404,
      'RESOURCE_NOT_FOUND',
    ]);
    const del = await e.master.delete(`/admin/transfers/${t.id}/photos/${masters}?version=${cur.version}`);
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    cur = del.body as Tr;
    expect((await sm.get(`/admin/transfers/${t.id}`)).body.photos).toHaveLength(1);
    // ảnh cả phiếu đủ cho dòng lệch vượt ngưỡng (400 → 300 = 25%)
    const rec = await sm.post(`/admin/transfers/${t.id}/receive`, {
      version: cur.version,
      lines: [{ line_id: line.id, received_g: 300, variance_reason: 'Hỏng khi vận chuyển' }],
    });
    expect(rec.status, JSON.stringify(rec.body)).toBe(200);
    // đã nhận ⇒ không gắn / gỡ nữa
    const done = rec.body as Tr;
    expect(err(await attach(sm, done, await photo(sm.userId)))).toEqual([409, 'INVALID_STATE_TRANSITION']);
    expect(err(await sm.delete(`/admin/transfers/${t.id}/photos/${mine}?version=${done.version}`))).toEqual([
      409,
      'INVALID_STATE_TRANSITION',
    ]);
    // danh sách không kèm ảnh, chi tiết có
    const list = (await sm.get('/admin/transfers')).body as { items: Tr[] };
    expect(list.items.find((x) => x.id === t.id)?.photos).toBeUndefined();
  });
});
