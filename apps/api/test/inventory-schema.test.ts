import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type MigratedDb, startMigratedDb } from './helpers/db';

// CP06 lát 1 — schema chứng từ kho (0014_stock_documents) trên PostgreSQL THẬT, chạy bằng role app_rw.
// Cổng: vòng đời điều chuyển theo transfer.json; chứng từ có duyệt (người duyệt ≠ người tạo, khóa nội dung sau khi gửi);
// dòng theo giai đoạn; ảnh chứng từ mở rộng; đối soát tổng phát sinh = số dư chạy được.
const id = () => randomUUID();
const hex = () => randomBytes(3).toString('hex').toUpperCase();
type Q = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

describe('0014_stock_documents', () => {
  let db: MigratedDb;
  let app: Q;
  let userId: string;
  let approverId: string;
  let whLoc: string;
  let storeLoc: string;
  let skuId: string;
  let otherSku: string;
  let seq = 0;

  beforeAll(async () => {
    db = await startMigratedDb();
    app = (sql, params = []) => db.q(sql, params, db.roleUrl('app_rw'));
    userId = id();
    approverId = id();
    for (const u of [userId, approverId])
      await db.q(`INSERT INTO core.users (id, type, email, password_hash) VALUES ($1, 'MASTER', $2, 'x')`, [
        u,
        `m-${hex().toLowerCase()}@fruit.test`,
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

  const batch = async () => {
    const b = id();
    seq++;
    await app(
      `INSERT INTO core.inventory_batches (id, code, sku_id, received_at, qty_in_g, invoice_amount, status)
       VALUES ($1, $2, $3, now(), 10000, 500000, 'ACTIVE')`,
      [b, `B261202-${seq}`, skuId],
    );
    return b;
  };
  const transfer = async () => {
    const t = id();
    seq++;
    await app(
      `INSERT INTO core.transfers (id, code, from_location_id, to_location_id, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [t, `CK261202-${seq}`, whLoc, storeLoc, userId],
    );
    return t;
  };
  const tline = async (t: string, b: string, o: { sku?: string; g?: number } = {}) => {
    const l = id();
    await app(
      `INSERT INTO core.transfer_lines (id, transfer_id, line_no, batch_id, sku_id, requested_g) VALUES ($1, $2, 1, $3, $4, $5)`,
      [l, t, b, o.sku ?? skuId, o.g ?? 3000],
    );
    return l;
  };
  const setT = (t: string, set: string, params: unknown[] = []) =>
    app(`UPDATE core.transfers SET ${set} WHERE id = $1`, [t, ...params]);

  it('điều chuyển: đủ vòng DRAFT → PICKING → IN_TRANSIT → RECEIVED → CLOSED; mốc do server đặt', async () => {
    const b = await batch();
    const t = await transfer();
    const l = await tline(t, b);
    await setT(t, `status = 'PICKING'`);
    await app(`UPDATE core.transfer_lines SET shipped_g = 2950, shipped_units = 0 WHERE id = $1`, [l]);
    await setT(t, `status = 'IN_TRANSIT', shipped_by = $2`, [userId]);
    // đã xuất: không sửa lượng xuất / yêu cầu, không thêm / xóa dòng; chỉ ghi lượng nhận
    await expect(app(`UPDATE core.transfer_lines SET shipped_g = 1 WHERE id = $1`, [l])).rejects.toThrow(
      /chỉ ghi lượng nhận/,
    );
    await expect(app(`DELETE FROM core.transfer_lines WHERE id = $1`, [l])).rejects.toThrow(/chỉ xóa dòng/);
    await expect(tline(t, await batch())).rejects.toThrow(/chỉ thêm dòng/);
    await app(
      `UPDATE core.transfer_lines SET received_g = 2900, received_units = 0, variance_reason = 'Hao do vận chuyển' WHERE id = $1`,
      [l],
    );
    await expect(setT(t, `to_location_id = $2`, [whLoc])).rejects.toThrow();
    await setT(t, `status = 'RECEIVED', received_by = $2`, [userId]);
    await setT(t, `status = 'CLOSED'`);
    const [r] = await app(
      `SELECT shipped_at > now() - interval '1 minute' AS shipped_now, received_at IS NOT NULL AS rec, closed_at IS NOT NULL AS closed
         FROM core.transfers WHERE id = $1`,
      [t],
    );
    expect(r).toEqual({ shipped_now: true, rec: true, closed: true });
    // đã đóng: không sửa / hủy / xóa
    await expect(setT(t, `note = 'x'`)).rejects.toThrow(/đã đóng/);
    await expect(app(`DELETE FROM core.transfers WHERE id = $1`, [t])).rejects.toThrow();
    await expect(app(`UPDATE core.transfer_lines SET variance_reason = 'x' WHERE id = $1`, [l])).rejects.toThrow();
  });

  it('điều chuyển: bước nhảy sai / hủy sau khi nhận / cùng nơi / mặt hàng không khớp lô ⇒ bị chặn', async () => {
    const b = await batch();
    const t = await transfer();
    await expect(setT(t, `status = 'IN_TRANSIT', shipped_by = $2`, [userId])).rejects.toThrow(/không hợp lệ/);
    await expect(tline(t, b, { sku: otherSku })).rejects.toThrow(/không khớp lô/);
    const l = await tline(t, b);
    await expect(
      app(`UPDATE core.transfer_lines SET received_g = 1, received_units = 0 WHERE id = $1`, [l]),
    ).rejects.toThrow();
    await expect(
      app(
        `INSERT INTO core.transfers (id, code, from_location_id, to_location_id, created_by) VALUES ($1, 'CK261202-99999', $2, $2, $3)`,
        [id(), whLoc, userId],
      ),
    ).rejects.toThrow(/transfers_locations/);
    await expect(
      app(
        `INSERT INTO core.transfers (id, code, from_location_id, to_location_id, created_by, status) VALUES ($1, 'CK261202-99998', $2, $3, $4, 'PICKING')`,
        [id(), whLoc, storeLoc, userId],
      ),
    ).rejects.toThrow(/phiếu tạm/);
    // phiếu tạm xóa được (dây chuyền xóa dòng)
    await app(`DELETE FROM core.transfers WHERE id = $1`, [t]);
    expect(await app(`SELECT 1 FROM core.transfer_lines WHERE id = $1`, [l])).toHaveLength(0);
    // hủy khi đang vận chuyển được (lý do bắt buộc); đã nhận → hủy được (Master — dịch vụ kiểm); đã đóng thì không
    const t2 = await transfer();
    await setT(t2, `status = 'PICKING'`);
    await setT(t2, `status = 'IN_TRANSIT', shipped_by = $2`, [userId]);
    await expect(setT(t2, `status = 'CANCELLED', cancelled_by = $2`, [userId])).rejects.toThrow(/transfers_lifecycle/);
    await setT(t2, `status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'Xe hỏng giữa đường'`, [userId]);
    const t3 = await transfer();
    await setT(t3, `status = 'PICKING'`);
    await setT(t3, `status = 'IN_TRANSIT', shipped_by = $2`, [userId]);
    await setT(t3, `status = 'RECEIVED', received_by = $2`, [userId]);
    await setT(t3, `status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'Chuyển nhầm cửa hàng'`, [userId]);
    const t4 = await transfer();
    await setT(t4, `status = 'PICKING'`);
    await setT(t4, `status = 'IN_TRANSIT', shipped_by = $2`, [userId]);
    await setT(t4, `status = 'RECEIVED', received_by = $2`, [userId]);
    await setT(t4, `status = 'CLOSED'`);
    await expect(setT(t4, `status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'Nhầm'`, [userId])).rejects.toThrow(
      /đã đóng/,
    );
  });

  const docs = [
    {
      name: 'kiểm kê',
      table: 'core.stocktakes',
      lines: 'core.stocktake_lines',
      fk: 'stocktake_id',
      insert: (d: string) =>
        app(`INSERT INTO core.stocktakes (id, code, location_id, created_by) VALUES ($1, $2, $3, $4)`, [
          d,
          `KK261202-${++seq}`,
          storeLoc,
          userId,
        ]),
      line: (d: string, b: string, sku = skuId) =>
        app(
          `INSERT INTO core.stocktake_lines (id, stocktake_id, batch_id, sku_id, book_g) VALUES ($1, $2, $3, $4, 1000)`,
          [id(), d, b, sku],
        ),
    },
    {
      name: 'hủy hàng',
      table: 'core.spoilage_logs',
      lines: 'core.spoilage_lines',
      fk: 'spoilage_id',
      insert: (d: string) =>
        app(
          `INSERT INTO core.spoilage_logs (id, code, location_id, reason_code, created_by) VALUES ($1, $2, $3, 'ROTTEN', $4)`,
          [d, `HH261202-${++seq}`, storeLoc, userId],
        ),
      line: (d: string, b: string, sku = skuId) =>
        app(`INSERT INTO core.spoilage_lines (id, spoilage_id, batch_id, sku_id, qty_g) VALUES ($1, $2, $3, $4, 500)`, [
          id(),
          d,
          b,
          sku,
        ]),
    },
    {
      name: 'dùng nội bộ',
      table: 'core.internal_use_logs',
      lines: 'core.internal_use_lines',
      fk: 'internal_use_id',
      insert: (d: string) =>
        app(
          `INSERT INTO core.internal_use_logs (id, code, location_id, purpose, created_by) VALUES ($1, $2, $3, 'Làm mẫu thử', $4)`,
          [d, `XD261202-${++seq}`, storeLoc, userId],
        ),
      line: (d: string, b: string, sku = skuId) =>
        app(
          `INSERT INTO core.internal_use_lines (id, internal_use_id, batch_id, sku_id, qty_g) VALUES ($1, $2, $3, $4, 500)`,
          [id(), d, b, sku],
        ),
    },
  ];

  const [stocktakeDoc, spoilageDoc] = docs as [(typeof docs)[number], (typeof docs)[number]];
  for (const k of docs)
    it(`${k.name}: gửi duyệt khóa nội dung; người duyệt ≠ người tạo; trả lại ⇒ sửa được; hoàn thành ⇒ chỉ hủy`, async () => {
      const b = await batch();
      const d = id();
      await k.insert(d);
      await expect(k.line(d, b, otherSku)).rejects.toThrow(/không khớp lô/);
      await k.line(d, b);
      // phiếu hủy / dùng nội bộ: không hoàn thành thẳng từ phiếu tạm (phải qua chờ duyệt); kiểm kê trong định mức thì được
      if (k.table !== 'core.stocktakes')
        await expect(
          app(`UPDATE ${k.table} SET status = 'COMPLETED', approved_by = $2, completed_by = $2 WHERE id = $1`, [
            d,
            approverId,
          ]),
        ).rejects.toThrow(/phải gửi duyệt trước/);
      await app(`UPDATE ${k.table} SET status = 'PENDING_APPROVAL' WHERE id = $1`, [d]);
      const [p] = await app(`SELECT submitted_at IS NOT NULL AS s FROM ${k.table} WHERE id = $1`, [d]);
      expect(p).toEqual({ s: true });
      // đã gửi duyệt: không sửa nội dung, không thêm / sửa / xóa dòng, không xóa phiếu
      await expect(app(`UPDATE ${k.table} SET note = 'đổi' WHERE id = $1`, [d])).rejects.toThrow(/không sửa nội dung/);
      await expect(k.line(d, await batch())).rejects.toThrow(/không còn là phiếu tạm/);
      await expect(app(`DELETE FROM ${k.lines} WHERE ${k.fk} = $1`, [d])).rejects.toThrow(/không còn là phiếu tạm/);
      await expect(app(`DELETE FROM ${k.table} WHERE id = $1`, [d])).rejects.toThrow(/chỉ xóa được phiếu tạm/);
      // trả lại ⇒ phiếu tạm, mốc gửi bị xóa
      await app(`UPDATE ${k.table} SET status = 'DRAFT' WHERE id = $1`, [d]);
      await app(`UPDATE ${k.table} SET note = 'đã sửa' WHERE id = $1`, [d]);
      await app(`UPDATE ${k.table} SET status = 'PENDING_APPROVAL' WHERE id = $1`, [d]);
      // tự duyệt bị chặn
      await expect(
        app(`UPDATE ${k.table} SET status = 'COMPLETED', approved_by = $2, completed_by = $2 WHERE id = $1`, [
          d,
          userId,
        ]),
      ).rejects.toThrow(/approver/);
      await app(`UPDATE ${k.table} SET status = 'COMPLETED', approved_by = $2, completed_by = $2 WHERE id = $1`, [
        d,
        approverId,
      ]);
      const [c] = await app(
        `SELECT approved_at IS NOT NULL AS a, completed_at IS NOT NULL AS c, submitted_at IS NOT NULL AS s FROM ${k.table} WHERE id = $1`,
        [d],
      );
      expect(c).toEqual({ a: true, c: true, s: true });
      await expect(app(`UPDATE ${k.table} SET status = 'DRAFT' WHERE id = $1`, [d])).rejects.toThrow(/không hợp lệ/);
      await expect(app(`UPDATE ${k.table} SET approved_by = $2 WHERE id = $1`, [d, null])).rejects.toThrow();
      await expect(
        app(`UPDATE ${k.table} SET status = 'CANCELLED', cancelled_by = $2 WHERE id = $1`, [d, userId]),
      ).rejects.toThrow(/lifecycle/);
      await app(
        `UPDATE ${k.table} SET status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'Nhập nhầm phiếu' WHERE id = $1`,
        [d, userId],
      );
      await expect(app(`UPDATE ${k.table} SET note = 'x' WHERE id = $1`, [d])).rejects.toThrow(/đã hủy/);
      // phiếu mới phải là phiếu tạm; sửa / xóa / TRUNCATE ngoài cột cho phép ⇒ không có quyền
      await expect(app(`UPDATE ${k.table} SET created_by = $2 WHERE id = $1`, [d, approverId])).rejects.toThrow(
        /permission denied/,
      );
      await expect(app(`TRUNCATE ${k.lines}`)).rejects.toThrow(/permission denied/);
    });

  it('kiểm kê: mốc đếm do server đặt; trong định mức hoàn thành thẳng (DRAFT → COMPLETED)', async () => {
    const b = await batch();
    const d = id();
    await stocktakeDoc.insert(d);
    const l = id();
    await app(
      `INSERT INTO core.stocktake_lines (id, stocktake_id, batch_id, sku_id, book_g, counted_g, counted_units, counted_by, counted_at)
       VALUES ($1, $2, $3, $4, 1000, 980, 0, $5, '2000-01-01')`,
      [l, d, b, skuId, userId],
    );
    const [x] = await app(
      `SELECT counted_at > now() - interval '1 minute' AS now FROM core.stocktake_lines WHERE id = $1`,
      [l],
    );
    expect(x).toEqual({ now: true });
    await app(
      `UPDATE core.stocktake_lines SET counted_g = NULL, counted_units = NULL, counted_by = NULL WHERE id = $1`,
      [l],
    );
    const [y] = await app(`SELECT counted_at FROM core.stocktake_lines WHERE id = $1`, [l]);
    expect(y).toEqual({ counted_at: null });
    await expect(
      app(`INSERT INTO core.stocktake_lines (id, stocktake_id, batch_id, sku_id) VALUES ($1, $2, $3, $4)`, [
        id(),
        d,
        b,
        skuId,
      ]),
    ).rejects.toThrow(/stocktake_lines_stocktake_id_batch_id_key|duplicate/);
    await app(`UPDATE core.stocktakes SET status = 'COMPLETED', completed_by = $2 WHERE id = $1`, [d, userId]);
  });

  it('phiếu hủy sinh từ kiểm kê phải cùng vị trí; không đổi phiếu kiểm liên kết', async () => {
    const st = id();
    await stocktakeDoc.insert(st);
    await expect(
      app(
        `INSERT INTO core.spoilage_logs (id, code, location_id, stocktake_id, reason_code, created_by) VALUES ($1, $2, $3, $4, 'ROTTEN', $5)`,
        [id(), `HH261202-${++seq}`, whLoc, st, userId],
      ),
    ).rejects.toThrow(/cùng vị trí/);
    const sp = id();
    await app(
      `INSERT INTO core.spoilage_logs (id, code, location_id, stocktake_id, reason_code, created_by) VALUES ($1, $2, $3, $4, 'ROTTEN', $5)`,
      [sp, `HH261202-${++seq}`, storeLoc, st, userId],
    );
    await expect(
      app(`UPDATE core.spoilage_logs SET reason_code = 'BAD_X', stocktake_id = NULL WHERE id = $1`, [sp]),
    ).rejects.toThrow();
    await expect(
      app(
        `INSERT INTO core.spoilage_logs (id, code, location_id, reason_code, created_by) VALUES ($1, $2, $3, 'thối', $4)`,
        [id(), `HH261202-${++seq}`, storeLoc, userId],
      ),
    ).rejects.toThrow(/spoilage_logs_reason/);
  });

  it('ảnh chứng từ: gắn được vào phiếu hủy / điều chuyển; không gỡ khi đã hoàn thành; không gắn vào phiếu đã hủy', async () => {
    const f = id();
    await db.q(
      `INSERT INTO core.files (id, kind, mime, storage_key, declared_bytes, declared_sha256, created_by)
       VALUES ($1, 'IMPORT', 'image/jpeg', $2, 10, $3, $4)`,
      [f, `k/${f}`, randomBytes(32), userId],
    );
    const link = (type: string, owner: string) =>
      app(`INSERT INTO core.file_links (owner_type, owner_id, file_id, role) VALUES ($1, $2, $3, 'GOODS')`, [
        type,
        owner,
        f,
      ]);
    const sp = id();
    await spoilageDoc.insert(sp);
    await link('spoilage_log', sp);
    await app(`UPDATE core.spoilage_logs SET status = 'PENDING_APPROVAL' WHERE id = $1`, [sp]);
    await app(`UPDATE core.spoilage_logs SET status = 'COMPLETED', approved_by = $2, completed_by = $2 WHERE id = $1`, [
      sp,
      approverId,
    ]);
    await expect(app(`DELETE FROM core.file_links WHERE owner_id = $1`, [sp])).rejects.toThrow(/không gỡ ảnh/);
    await app(
      `UPDATE core.spoilage_logs SET status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'Nhầm lô' WHERE id = $1`,
      [sp, userId],
    );
    await expect(link('spoilage_log', sp)).rejects.toThrow(/đã hủy/);
    const t = await transfer();
    await link('transfer', t);
    await expect(link('transfer', id())).rejects.toThrow(/không tồn tại/);
  });

  it('review lát 1: chờ duyệt phải có người duyệt; mốc / người thực hiện / tổng không sửa lại được', async () => {
    const k = spoilageDoc;
    const d = id();
    await k.insert(d);
    await k.line(d, await batch());
    await app(`UPDATE core.spoilage_logs SET total_value = 700000, status = 'PENDING_APPROVAL' WHERE id = $1`, [d]);
    // I1: tự hoàn thành không người duyệt
    await expect(
      app(`UPDATE core.spoilage_logs SET status = 'COMPLETED', completed_by = $2 WHERE id = $1`, [d, userId]),
    ).rejects.toThrow(/phải có người duyệt/);
    await expect(app(`UPDATE core.spoilage_logs SET total_value = 1 WHERE id = $1`, [d])).rejects.toThrow(/tổng/);
    await app(`UPDATE core.spoilage_logs SET status = 'COMPLETED', approved_by = $2, completed_by = $2 WHERE id = $1`, [
      d,
      approverId,
    ]);
    // I2: mốc thời gian không có quyền cột; I3: tổng đã chốt
    await expect(app(`UPDATE core.spoilage_logs SET completed_at = '2020-01-01' WHERE id = $1`, [d])).rejects.toThrow(
      /permission denied/,
    );
    await expect(app(`UPDATE core.spoilage_logs SET total_value = 1 WHERE id = $1`, [d])).rejects.toThrow(/tổng/);
    await expect(app(`UPDATE core.spoilage_logs SET completed_by = $2 WHERE id = $1`, [d, userId])).rejects.toThrow(
      /chỉ ghi lúc hoàn thành/,
    );
    // điều chuyển: người xuất / mốc xuất không sửa lại được
    const t = await transfer();
    await setT(t, `status = 'PICKING'`);
    await setT(t, `status = 'IN_TRANSIT', shipped_by = $2`, [userId]);
    await expect(setT(t, `shipped_at = '2020-01-01'`)).rejects.toThrow(/permission denied/);
    await expect(setT(t, `shipped_by = $2`, [approverId])).rejects.toThrow(/người xuất/);
    await setT(t, `status = 'RECEIVED', received_by = $2`, [userId]);
    await expect(setT(t, `received_by = $2`, [approverId])).rejects.toThrow(/người nhận/);
  });

  it('review lát 1: xóa phiếu kiểm tạm có phiếu hủy liên kết ⇒ phiếu hủy mất liên kết; ảnh gắn theo dòng', async () => {
    const st = id();
    await stocktakeDoc.insert(st);
    const sp = id();
    await app(
      `INSERT INTO core.spoilage_logs (id, code, location_id, stocktake_id, reason_code, created_by) VALUES ($1, $2, $3, $4, 'ROTTEN', $5)`,
      [sp, `HH261202-${++seq}`, storeLoc, st, userId],
    );
    await app(`DELETE FROM core.stocktakes WHERE id = $1`, [st]);
    expect(await app(`SELECT stocktake_id FROM core.spoilage_logs WHERE id = $1`, [sp])).toEqual([
      { stocktake_id: null },
    ]);
    const l = id();
    await app(
      `INSERT INTO core.spoilage_lines (id, spoilage_id, batch_id, sku_id, qty_g) VALUES ($1, $2, $3, $4, 500)`,
      [l, sp, await batch(), skuId],
    );
    const f = id();
    await db.q(
      `INSERT INTO core.files (id, kind, mime, storage_key, declared_bytes, declared_sha256, created_by)
       VALUES ($1, 'IMPORT', 'image/jpeg', $2, 10, $3, $4)`,
      [f, `k/${f}`, randomBytes(32), userId],
    );
    await app(
      `INSERT INTO core.file_links (owner_type, owner_id, file_id, role) VALUES ('spoilage_line', $1, $2, 'GOODS')`,
      [l, f],
    );
    await expect(
      app(
        `INSERT INTO core.file_links (owner_type, owner_id, file_id, role) VALUES ('stocktake_line', $1, $2, 'GOODS')`,
        [id(), f],
      ),
    ).rejects.toThrow(/không tồn tại/);
  });

  it('đối soát sổ kho: khớp ⇒ rỗng (app_rw chạy được)', async () => {
    const b = await batch();
    await app(
      `INSERT INTO core.stock_movements (id, business_date, location_id, batch_id, sku_id, movement_type, qty_g, qty_units,
         cost_amount, source_type, source_id, created_by)
       VALUES ($1, current_date, $2, $3, $4, 'PURCHASE_IN', 10000, 0, 500000, 'goods_receipt', $5, $6)`,
      [id(), whLoc, b, skuId, id(), userId],
    );
    expect(await app(`SELECT * FROM core.stock_reconcile()`)).toEqual([]);
  });
});
