import { revalueAfterCancel } from './cost-posting';
import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';
import { v7 as uuidv7 } from 'uuid';
import { escapeLike, stockBase, type SaleUnitType } from '../catalog/catalog-rules';
import type { Principal } from '../common/access';
import { AuditOutboxService, type Tx } from '../common/audit-outbox.service';
import { AppError } from '../common/errors';
import type { RequestStore } from '../common/request-context';
import { ScopeService } from '../common/scope.service';
import type { Prisma } from '../generated/prisma/client';
import { nextCodes, vnDay } from '../common/stock-db';
import type { ObjectStorage } from '../infra/object-storage.service';
import { assertEvidencePhoto, evidenceDownloadUrl, MAX_PHOTOS } from './evidence-photo';
import { batchValue, roundDiv } from './valuation';
import { lockBatches, type MovementInput, postMovements, suggestFefo, usableFor } from './stock-ledger';

export interface TransferLineInput {
  sku_id: string;
  /** bỏ trống ⇒ hệ thống chọn lô theo hạn dùng tại nơi xuất (có thể tách nhiều dòng) */
  batch_id?: string;
  requested_g?: number;
  requested_units?: number;
}
export interface TransferCreate {
  from_location_id: string;
  to_location_id: string;
  note?: string | null;
  expected_at?: string | null;
  lines?: TransferLineInput[];
}
export interface TransferUpdate {
  version: number;
  from_location_id?: string;
  to_location_id?: string;
  note?: string | null;
  expected_at?: string | null;
}
export interface TransferLineUpdate {
  requested_g?: number;
  requested_units?: number;
  shipped_g?: number;
  shipped_units?: number;
}
export interface ReceiveLine {
  line_id: string;
  received_g?: number;
  received_units?: number;
  variance_reason?: string | null;
}
export interface TransferListQuery {
  status?: 'DRAFT' | 'PICKING' | 'IN_TRANSIT' | 'RECEIVED' | 'CLOSED' | 'CANCELLED';
  location_id?: string;
  overdue?: boolean;
  q?: string;
  limit: number;
  after?: string;
}

const MAX_LINES = 500;
/** Phiếu đang vận chuyển quá số giờ này (hoặc quá giờ dự kiến tới) ⇒ cảnh báo quá hạn nhận (§5.10). */
export const OVERDUE_HOURS = 24;
/** ảnh lệch khi nhận: ảnh cân hoặc ảnh hàng hỏng, chụp trực tiếp bằng camera của ứng dụng (ADR-014) */
const PHOTO_KINDS = ['PHOTO_WEIGHT', 'PHOTO_SPOILAGE'];
/**
 * Ngưỡng lệch khi nhận (Tiến chốt 2026-12-02, thay "1% hoặc 200 g" của §5.10): lệch TRÊN 10% lượng xuất ⇒ bắt buộc lý do.
 * Áp cho từng chiều có xuất (gam, số quả, số đơn vị); dưới ngưỡng vẫn ghi lệch vào sổ, chỉ không bắt giải trình.
 */
export const VARIANCE_BP = 1000n; // 10% = 1.000 phần vạn
const overPct = (diff: bigint, shipped: bigint) => (diff < 0n ? -diff : diff) * 10_000n > shipped * VARIANCE_BP;

const READ = ['transfer:create', 'transfer:ship', 'transfer:receive'] as const;
const LOC = {
  select: { id: true, code: true, name: true, type: true, storeId: true, warehouseId: true, archivedAt: true },
};
const INCLUDE = {
  fromLocation: LOC,
  toLocation: LOC,
  creator: { select: { id: true, email: true, staff: { select: { fullName: true } } } },
  lines: {
    orderBy: { lineNo: 'asc' },
    include: {
      batch: {
        select: {
          id: true,
          code: true,
          expiryDate: true,
          qtyInG: true,
          qtyInUnits: true,
          invoiceAmount: true,
          landedExtraAmount: true,
        },
      },
      sku: { select: { id: true, skuCode: true, name: true, saleUnitType: true } },
    },
  },
} satisfies Prisma.TransferInclude;
type TransferRow = Prisma.TransferGetPayload<{ include: typeof INCLUDE }>;
type Loc = TransferRow['fromLocation'];

/** gam (≤ 10⁸) ⇒ number trên dây — an toàn tuyệt đối */
const num = (v: bigint | null) => (v == null ? null : Number(v));

/** chiều số lượng theo kiểu bán: hàng đếm ⇒ đơn vị; hàng cân theo quả ⇒ gam (+ số quả tùy chọn); hàng cân khác ⇒ gam */
function dims(t: string, g: number | bigint | null | undefined, u: number | null | undefined) {
  const base = stockBase(t as SaleUnitType);
  if (base === 'COUNT') return { g: 0n, u: u ?? 0, primary: 'u' as const };
  if (base === 'GRAM') return { g: BigInt(g ?? 0), u: t === 'PIECE_BY_WEIGHT' ? (u ?? 0) : 0, primary: 'g' as const };
  throw invalid('Mặt hàng dịch vụ không có tồn kho', { field: 'sku_id' });
}

const valueOf = batchValue;

/**
 * Điều chuyển (CP06 lát 3 — §5.10, máy trạng thái `transfer.json`). Phiếu tạm → đang soạn → đang vận chuyển (xuất: trừ nơi
 * xuất, cộng vị trí "đang vận chuyển" của nơi nhận) → đã nhận (cân lại: trừ vị trí đang vận chuyển, cộng nơi nhận; lệch ghi
 * `TRANSFER_VARIANCE` tại vị trí đang vận chuyển) → đóng. Hủy: phiếu tạm / đang soạn (không phát sinh); đang vận chuyển
 * (đảo phát sinh xuất); đã nhận — chỉ Master, khi hàng nhận chưa xuất tiếp (đảo toàn bộ).
 *
 * Quyền theo vị trí: tạo / sửa phiếu tạm — `transfer:create` ở nơi xuất HOẶC nơi nhận (cửa hàng yêu cầu, kho chủ động); soạn
 * / xuất / hủy trước khi nhận — `transfer:ship` ở nơi xuất; nhận / đóng — `transfer:receive` ở nơi nhận; hủy sau khi nhận —
 * Master. Khóa: phiếu (FOR UPDATE) → lô (một lượt, id tăng dần) → số dư (trigger) → bộ đếm mã cuối cùng.
 */
@Injectable()
export class TransfersService {
  constructor(
    @Inject(TransactionHost) private readonly txHost: Tx,
    private readonly ao: AuditOutboxService,
    private readonly scope: ScopeService,
    private readonly cls: ClsService<RequestStore>,
  ) {}

  private get tx() {
    return this.txHost.tx;
  }
  private principal(): Principal {
    const p = this.cls.get('principal');
    if (!p) throw new AppError('AUTHENTICATION_REQUIRED', 'Cần đăng nhập');
    return p;
  }
  private isMaster() {
    return this.principal().userType === 'MASTER';
  }

  // ───────────────────────────── đọc ─────────────────────────────

  async list(q: TransferListQuery) {
    const locW = await this.readableWhere();
    const overdueBefore = new Date(Date.now() - OVERDUE_HOURS * 3_600_000);
    const rows = await this.tx.transfer.findMany({
      where: {
        AND: [
          locW ? { OR: [{ fromLocation: locW }, { toLocation: locW }] } : {},
          q.location_id ? { OR: [{ fromLocationId: q.location_id }, { toLocationId: q.location_id }] } : {},
          q.overdue
            ? { status: 'IN_TRANSIT', OR: [{ shippedAt: { lt: overdueBefore } }, { expectedAt: { lt: new Date() } }] }
            : {},
        ],
        ...(q.status ? { status: q.status } : {}),
        ...(q.q ? { code: { contains: escapeLike(q.q.toUpperCase()) } } : {}),
        ...(q.after ? { id: { lt: q.after } } : {}),
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
      include: INCLUDE,
    });
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((r) => this.wire(r)),
      next_after: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(id: string) {
    const r = await this.tx.transfer.findUnique({ where: { id }, include: INCLUDE });
    if (!r || !(await this.canRead(r))) throw notFound();
    return this.wire(r, await this.photos(r));
  }

  /** đường dẫn tải ảnh lệch gắn trên phiếu (người đọc được phiếu ở nơi xuất / nơi nhận, Master) */
  async photoUrl(id: string, fileId: string, storage: ObjectStorage) {
    const r = await this.tx.transfer.findUnique({ where: { id }, include: INCLUDE });
    if (!r || !(await this.canRead(r))) throw notFound();
    return evidenceDownloadUrl(this.tx, storage, fileId, [
      { ownerType: 'transfer', ownerIds: [r.id] },
      { ownerType: 'transfer_line', ownerIds: r.lines.map((l) => l.id) },
    ]);
  }

  // ───────────────────────────── phiếu tạm ─────────────────────────────

  async create(b: TransferCreate) {
    const p = this.principal();
    const [from, to] = await this.assertPair(b.from_location_id, b.to_location_id);
    this.assertFromAllowed(from);
    if (!(await this.has('transfer:create', from)) && !(await this.has('transfer:create', to)))
      throw invalid('Nơi xuất hoặc nơi nhận phải thuộc phạm vi của bạn', { field: 'from_location_id' });
    if ((b.lines?.length ?? 0) > MAX_LINES) throw invalid(`Một phiếu điều chuyển tối đa ${MAX_LINES} dòng`);
    const id = uuidv7();
    // phiếu tạm KHÔNG khóa lô (chỉ gợi ý — bước xuất khóa và kiểm lại) ⇒ giữ bộ đếm 'CK' không vướng thứ tự khóa lô
    const [code] = await nextCodes(this.tx, 'CK', 1);
    await this.tx.transfer.create({
      data: {
        id,
        code: code as string,
        fromLocationId: from.id,
        toLocationId: to.id,
        note: b.note ?? null,
        expectedAt: b.expected_at ? new Date(b.expected_at) : null,
        createdBy: p.userId,
      },
    });
    for (const l of b.lines ?? []) await this.insertLines(id, from.id, l);
    const r = await this.load(id);
    await this.audit('transfer.create', r);
    return this.wire(r, []);
  }

  async update(id: string, b: TransferUpdate) {
    const r = await this.lockEditable(id, b.version, 'DRAFT');
    const fromId = b.from_location_id ?? r.fromLocationId;
    const toId = b.to_location_id ?? r.toLocationId;
    if (fromId !== r.fromLocationId || toId !== r.toLocationId) {
      const [from, to] = await this.assertPair(fromId, toId);
      this.assertFromAllowed(from);
      if (!(await this.has('transfer:create', from)) && !(await this.has('transfer:create', to)))
        throw invalid('Nơi xuất hoặc nơi nhận phải thuộc phạm vi của bạn', { field: 'from_location_id' });
      if (fromId !== r.fromLocationId && r.lines.length)
        throw invalid('Đổi nơi xuất phải xóa hết dòng trước (lô thuộc nơi xuất cũ)', { field: 'from_location_id' });
    }
    await this.tx.transfer.update({
      where: { id },
      data: {
        fromLocationId: fromId,
        toLocationId: toId,
        ...(b.note !== undefined ? { note: b.note } : {}),
        ...(b.expected_at !== undefined ? { expectedAt: b.expected_at ? new Date(b.expected_at) : null } : {}),
        version: { increment: 1 },
      },
    });
    return this.after(id, 'transfer.update');
  }

  async remove(id: string) {
    const r = await this.lockEditable(id, undefined, 'DRAFT');
    if (r.createdBy !== this.principal().userId)
      throw new AppError('ACTION_FORBIDDEN', 'Chỉ người tạo được xóa phiếu tạm');
    await this.tx.fileLink.deleteMany({ where: { ownerType: 'transfer', ownerId: id } });
    await this.tx.fileLink.deleteMany({
      where: { ownerType: 'transfer_line', ownerId: { in: r.lines.map((l) => l.id) } },
    });
    await this.tx.transfer.delete({ where: { id } });
    await this.audit('transfer.delete', r);
    return { id, deleted: true };
  }

  async addLine(id: string, version: number, l: TransferLineInput) {
    const r = await this.lockEditable(id, version, 'DRAFT', 'PICKING');
    await this.insertLines(id, r.fromLocationId, l);
    await this.tx.transfer.update({ where: { id }, data: { version: { increment: 1 } } });
    return this.after(id, 'transfer.line_add');
  }

  async updateLine(id: string, lineId: string, version: number, b: TransferLineUpdate) {
    const r = await this.lockEditable(id, version, 'DRAFT', 'PICKING');
    const l = r.lines.find((x) => x.id === lineId);
    if (!l) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng điều chuyển');
    const t = l.sku.saleUnitType;
    const data: Prisma.TransferLineUpdateInput = {};
    if (b.requested_g !== undefined || b.requested_units !== undefined) {
      const d = dims(t, b.requested_g ?? l.requestedG, b.requested_units ?? l.requestedUnits);
      if (d.primary === 'u' ? d.u <= 0 : d.g <= 0n)
        throw invalid('Lượng yêu cầu phải lớn hơn 0', { field: 'requested_g' });
      data.requestedG = d.g;
      data.requestedUnits = d.u;
    }
    if (b.shipped_g !== undefined || b.shipped_units !== undefined) {
      if (r.status !== 'PICKING') throw invalid('Chỉ ghi lượng xuất khi phiếu đang soạn', { field: 'shipped_g' });
      await this.requireShip(r);
      const d = dims(t, b.shipped_g ?? l.shippedG, b.shipped_units ?? l.shippedUnits);
      data.shippedG = d.g;
      data.shippedUnits = d.u;
    }
    await this.tx.transferLine.update({ where: { id: lineId }, data });
    await this.tx.transfer.update({ where: { id }, data: { version: { increment: 1 } } });
    return this.after(id, 'transfer.line_update');
  }

  async removeLine(id: string, lineId: string, version: number) {
    const r = await this.lockEditable(id, version, 'DRAFT', 'PICKING');
    if (!r.lines.some((x) => x.id === lineId))
      throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng điều chuyển');
    await this.tx.fileLink.deleteMany({ where: { ownerType: 'transfer_line', ownerId: lineId } });
    await this.tx.transferLine.delete({ where: { id: lineId } });
    await this.tx.transfer.update({ where: { id }, data: { version: { increment: 1 } } });
    return this.after(id, 'transfer.line_remove');
  }

  // ───────────────────────────── chuyển trạng thái ─────────────────────────────

  /** Bắt đầu soạn (kho): phiếu tạm → đang soạn. */
  async startPicking(id: string, version: number) {
    const r = await this.lockState(id, version, 'DRAFT');
    await this.requireShip(r);
    if (!r.lines.length) throw invalid('Phiếu chưa có dòng');
    await this.tx.transfer.update({ where: { id }, data: { status: 'PICKING', version: { increment: 1 } } });
    return this.after(id, 'transfer.start_picking');
  }

  /**
   * Xuất (kho): đang soạn → đang vận chuyển. Lượng xuất chưa ghi ⇒ lấy lượng yêu cầu. Khóa mọi lô một lượt; kiểm lô còn dùng
   * được (chưa quá hạn) và đủ tồn ở nơi xuất; ghi `TRANSFER_OUT` nơi xuất + `TRANSFER_IN` vị trí đang vận chuyển.
   */
  async ship(id: string, version: number) {
    const p = this.principal();
    const r = await this.lockState(id, version, 'PICKING');
    await this.requireShip(r);
    const transit = await this.transitOf(r.toLocation);
    await lockBatches(
      this.tx,
      r.lines.map((l) => l.batchId),
    );
    const day = vnDay();
    const fresh = await this.load(id);
    const bal = await this.balances(
      r.fromLocationId,
      fresh.lines.map((l) => l.batchId),
    );
    const batches = await this.tx.inventoryBatch.findMany({
      where: { id: { in: fresh.lines.map((l) => l.batchId) } },
      select: { id: true, code: true, status: true, expiryDate: true, stopSellAppDate: true },
    });
    const ms: MovementInput[] = [];
    for (const l of fresh.lines) {
      const g = l.shippedG ?? l.requestedG;
      const u = l.shippedUnits ?? l.requestedUnits;
      if (l.shippedG == null)
        await this.tx.transferLine.update({ where: { id: l.id }, data: { shippedG: g, shippedUnits: u } });
      if (g === 0n && u === 0) continue;
      const b = batches.find((x) => x.id === l.batchId);
      const day10 = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
      if (
        !b ||
        !usableFor(
          { status: b.status, expiryDate: day10(b.expiryDate), stopSellAppDate: day10(b.stopSellAppDate) },
          'TRANSFER',
          day,
        )
      )
        throw new AppError(
          'INVALID_STATE_TRANSITION',
          `Lô ${l.batch.code} đã hết hạn dùng hoặc không còn bán — bỏ dòng`,
          {
            batch: l.batch.code,
          },
        );
      const have = bal.get(l.batchId) ?? { g: 0n, u: 0 };
      if (l.sku.saleUnitType === 'PIECE_BY_WEIGHT' && u === 0 && have.u > 0)
        throw invalid(`Lô ${l.batch.code} còn số quả ở nơi xuất — ghi cả số quả xuất`, {
          field: 'shipped_units',
          line_id: l.id,
        });
      if (have.g < g || have.u < u)
        throw new AppError('STOCK_INSUFFICIENT', `Lô ${l.batch.code} không đủ tồn ở nơi xuất`, { batch: l.batch.code });
      const v = valueOf(l.batch, l.sku.saleUnitType, g, u);
      const common = { batchId: l.batchId, skuId: l.skuId, sourceType: 'transfer', sourceId: id, sourceLineId: l.id };
      ms.push(
        {
          ...common,
          locationId: r.fromLocationId,
          movementType: 'TRANSFER_OUT',
          qtyG: -g,
          qtyUnits: -u,
          costAmount: v == null ? null : -v,
          createdBy: p.userId,
        },
        {
          ...common,
          locationId: transit,
          movementType: 'TRANSFER_IN',
          qtyG: g,
          qtyUnits: u,
          costAmount: v,
          createdBy: p.userId,
        },
      );
    }
    if (!ms.length) throw invalid('Phiếu không có lượng xuất nào');
    await postMovements(this.tx, ms, day);
    await this.tx.transfer.update({
      where: { id },
      data: { status: 'IN_TRANSIT', shippedBy: p.userId, version: { increment: 1 } },
    });
    return this.after(id, 'transfer.ship');
  }

  /**
   * Nhận (cửa hàng): đang vận chuyển → đã nhận. Mỗi dòng có lượng xuất phải ghi lượng nhận (cân / đếm lại). Lệch vượt ngưỡng
   * ⇒ bắt buộc lý do. Ghi tại vị trí đang vận chuyển: `TRANSFER_OUT` −nhận, `TRANSFER_VARIANCE` −(xuất − nhận); nơi nhận:
   * `TRANSFER_IN` +nhận ⇒ vị trí đang vận chuyển về 0.
   */
  async receive(id: string, version: number, lines: ReceiveLine[]) {
    const p = this.principal();
    const r = await this.lockState(id, version, 'IN_TRANSIT');
    if (!(await this.has('transfer:receive', r.toLocation)))
      throw new AppError('ACTION_FORBIDDEN', 'Bạn không có quyền nhận hàng ở nơi nhận');
    const byId = new Map(lines.map((x) => [x.line_id, x]));
    if (byId.size !== lines.length) throw invalid('Mỗi dòng chỉ ghi một lần', { field: 'lines' });
    for (const x of lines)
      if (!r.lines.some((l) => l.id === x.line_id))
        throw invalid('Dòng không thuộc phiếu', { field: 'lines', line_id: x.line_id });
    await lockBatches(
      this.tx,
      r.lines.map((l) => l.batchId),
    );
    // phát sinh vào vị trí đang vận chuyển lúc xuất (mỗi dòng có lượng xuất đúng một): nơi trừ + giá trị gốc — KHÔNG tính
    // lại theo giá lô hiện tại (lô chờ giá được nhập giá / sửa giá khi đang vận chuyển ⇒ vị trí đó vẫn về 0 cả giá trị)
    const shippedIn = new Map(
      (
        await this.tx.stockMovement.findMany({
          where: { sourceType: 'transfer', sourceId: id, movementType: 'TRANSFER_IN', reversalOfId: null },
          select: { sourceLineId: true, locationId: true, costAmount: true },
        })
      ).map((m) => [m.sourceLineId, m]),
    );
    // lệch vượt ngưỡng ⇒ bắt buộc ảnh (gắn cho dòng đó hoặc cả phiếu) — Tiến chốt 2026-12-02
    const pics = await this.photos(r);
    const headerPic = pics.some((x) => x.ownerType === 'transfer');
    const ms: MovementInput[] = [];
    const flagged: string[] = [];
    for (const l of r.lines) {
      const sg = l.shippedG ?? 0n;
      const su = l.shippedUnits ?? 0;
      if (sg === 0n && su === 0) continue;
      const x = byId.get(l.id);
      if (!x)
        throw invalid(`Dòng ${l.lineNo} (lô ${l.batch.code}) chưa ghi lượng nhận`, { field: 'lines', line_id: l.id });
      const d = dims(l.sku.saleUnitType, x.received_g ?? 0, x.received_units ?? 0);
      const dg = sg - d.g;
      const du = su - d.u;
      const over = overPct(dg, sg) || overPct(BigInt(du), BigInt(su));
      const reason = x.variance_reason?.trim() || null;
      if (over && !reason)
        throw invalid(`Dòng ${l.lineNo} (lô ${l.batch.code}) lệch vượt ngưỡng — bắt buộc ghi lý do`, {
          field: 'variance_reason',
          line_id: l.id,
        });
      if (over && !headerPic && !pics.some((x) => x.ownerType === 'transfer_line' && x.ownerId === l.id))
        throw invalid(
          `Dòng ${l.lineNo} (lô ${l.batch.code}) lệch vượt ngưỡng — bắt buộc ảnh chụp (gắn cho dòng hoặc cả phiếu)`,
          {
            field: 'photos',
            line_id: l.id,
          },
        );
      if (over) flagged.push(l.batch.code);
      await this.tx.transferLine.update({
        where: { id: l.id },
        data: { receivedG: d.g, receivedUnits: d.u, varianceReason: reason },
      });
      const sent = shippedIn.get(l.id);
      if (!sent)
        throw new AppError('INVALID_STATE_TRANSITION', `Dòng ${l.lineNo} không có phát sinh xuất — liên hệ quản trị`, {
          line_id: l.id,
        });
      const transit = sent.locationId;
      const vShip = sent.costAmount;
      const [num, den] = d.primary === 'u' ? [BigInt(d.u), BigInt(su)] : [d.g, sg];
      const vRecv = vShip == null ? null : den === 0n ? vShip : roundDiv(vShip * num, den);
      const common = {
        batchId: l.batchId,
        skuId: l.skuId,
        sourceType: 'transfer',
        sourceId: id,
        sourceLineId: l.id,
        createdBy: p.userId,
      };
      if (d.g !== 0n || d.u !== 0) {
        ms.push(
          {
            ...common,
            locationId: transit,
            movementType: 'TRANSFER_OUT',
            qtyG: -d.g,
            qtyUnits: -d.u,
            costAmount: vRecv == null ? null : -vRecv,
          },
          {
            ...common,
            locationId: r.toLocationId,
            movementType: 'TRANSFER_IN',
            qtyG: d.g,
            qtyUnits: d.u,
            costAmount: vRecv,
          },
        );
      }
      if (dg !== 0n || du !== 0)
        ms.push({
          ...common,
          locationId: transit,
          movementType: 'TRANSFER_VARIANCE',
          qtyG: -dg,
          qtyUnits: -du,
          costAmount: vShip == null || vRecv == null ? null : -(vShip - vRecv),
          reasonCode: 'TRANSFER_RECEIVE',
        });
    }
    await postMovements(this.tx, ms, vnDay());
    await this.tx.transfer.update({
      where: { id },
      data: { status: 'RECEIVED', receivedBy: p.userId, version: { increment: 1 } },
    });
    const out = await this.load(id);
    await this.audit('transfer.receive', out, flagged.length ? { variance_over_threshold: flagged } : {});
    return this.wire(out, await this.photos(out));
  }

  // ───────────────────────────── ảnh lệch khi nhận ─────────────────────────────

  /**
   * Gắn ảnh bằng chứng lệch (nơi nhận, khi đang vận chuyển — trước lúc ghi nhận): người có quyền nhận ở nơi nhận, ảnh của
   * chính mình, chụp trực tiếp (ảnh cân / ảnh hàng hỏng); gắn cho cả phiếu hoặc một dòng; tối đa 20 ảnh.
   */
  async attachPhoto(id: string, version: number, fileId: string, lineId: string | undefined) {
    const p = this.principal();
    const r = await this.lockState(id, version, 'IN_TRANSIT');
    if (!(await this.has('transfer:receive', r.toLocation)))
      throw new AppError('ACTION_FORBIDDEN', 'Bạn không có quyền nhận hàng ở nơi nhận');
    if (lineId !== undefined && !r.lines.some((l) => l.id === lineId))
      throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng');
    await assertEvidencePhoto(this.tx, p.userId, fileId, PHOTO_KINDS, 'ảnh cân hoặc ảnh hàng hỏng');
    if ((await this.photos(r)).length >= MAX_PHOTOS)
      throw invalid(`Một phiếu tối đa ${MAX_PHOTOS} ảnh`, { field: 'file_id' });
    await this.tx.fileLink.create({
      data: { ownerType: lineId ? 'transfer_line' : 'transfer', ownerId: lineId ?? id, fileId, role: 'GOODS' },
    });
    await this.tx.transfer.update({ where: { id }, data: { version: { increment: 1 } } });
    const out = await this.load(id);
    await this.audit('transfer.photo_add', out, { file: fileId, line: lineId ?? null });
    return this.wire(out, await this.photos(out));
  }

  /** Gỡ ảnh (khi còn đang vận chuyển): chỉ người đã gắn ảnh đó. */
  async detachPhoto(id: string, version: number, fileId: string) {
    const p = this.principal();
    const r = await this.lockState(id, version, 'IN_TRANSIT');
    if (!(await this.has('transfer:receive', r.toLocation)))
      throw new AppError('ACTION_FORBIDDEN', 'Bạn không có quyền nhận hàng ở nơi nhận');
    const d = await this.tx.fileLink.deleteMany({
      where: {
        fileId,
        file: { createdBy: p.userId },
        OR: [
          { ownerType: 'transfer', ownerId: id },
          { ownerType: 'transfer_line', ownerId: { in: r.lines.map((l) => l.id) } },
        ],
      },
    });
    if (!d.count) throw new AppError('RESOURCE_NOT_FOUND', 'Ảnh không gắn với phiếu này (hoặc không do bạn gắn)');
    await this.tx.transfer.update({ where: { id }, data: { version: { increment: 1 } } });
    const out = await this.load(id);
    await this.audit('transfer.photo_remove', out, { file: fileId });
    return this.wire(out, await this.photos(out));
  }

  /** Đóng (cửa hàng nhận / Master): đã nhận → đóng. */
  async close(id: string, version: number) {
    const r = await this.lockState(id, version, 'RECEIVED');
    if (!this.isMaster() && !(await this.has('transfer:receive', r.toLocation)))
      throw new AppError('ACTION_FORBIDDEN', 'Bạn không có quyền đóng phiếu ở nơi nhận');
    await this.tx.transfer.update({ where: { id }, data: { status: 'CLOSED', version: { increment: 1 } } });
    return this.after(id, 'transfer.close');
  }

  /**
   * Hủy. Phiếu tạm / đang soạn: kho (xuất) hoặc Master, không phát sinh. Đang vận chuyển: kho hoặc Master, đảo phát sinh
   * xuất (hàng quay về nơi xuất). Đã nhận: chỉ Master, hàng nhận còn đủ ở nơi nhận (chưa xuất tiếp), đảo toàn bộ.
   */
  async cancel(id: string, version: number, reason: string) {
    const p = this.principal();
    const r = await this.lockAny(id);
    if (r.version !== version) throw versionConflict(r.version);
    if (r.status === 'CLOSED' || r.status === 'CANCELLED')
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu đã đóng / đã hủy', { status: r.status });
    if (r.status === 'RECEIVED') {
      if (!this.isMaster()) throw new AppError('ACTION_FORBIDDEN', 'Chỉ Master được hủy phiếu đã nhận');
    } else if (!this.isMaster()) await this.requireShip(r);
    let reversed = 0;
    if (r.status === 'IN_TRANSIT' || r.status === 'RECEIVED') {
      await lockBatches(
        this.tx,
        r.lines.map((l) => l.batchId),
      );
      if (r.status === 'RECEIVED') {
        // hàng nhận chưa xuất tiếp: tồn hiện tại ở nơi nhận ≥ lượng đã nhận của từng lô (đọc SAU khóa lô)
        const bal = await this.balances(
          r.toLocationId,
          r.lines.map((l) => l.batchId),
        );
        for (const l of r.lines) {
          const have = bal.get(l.batchId) ?? { g: 0n, u: 0 };
          if (have.g < (l.receivedG ?? 0n) || have.u < (l.receivedUnits ?? 0))
            throw new AppError(
              'INVALID_STATE_TRANSITION',
              `Hàng lô ${l.batch.code} đã xuất tiếp / bán ở nơi nhận — không hủy được`,
              {
                batch: l.batch.code,
              },
            );
        }
      }
      const originals = await this.tx.stockMovement.findMany({
        where: { sourceType: 'transfer', sourceId: id, reversalOfId: null, reversedBy: null },
        orderBy: { id: 'desc' }, // đảo mới nhất trước (nhận rồi mới xuất) — thứ tự xác định, không phụ thuộc kế hoạch truy vấn
      });
      await postMovements(
        this.tx,
        originals.map((m) => ({
          locationId: m.locationId,
          batchId: m.batchId,
          skuId: m.skuId,
          movementType: m.movementType,
          qtyG: -m.qtyG,
          qtyUnits: -m.qtyUnits,
          costAmount: m.costAmount == null ? null : -m.costAmount,
          sourceType: m.sourceType,
          sourceId: m.sourceId,
          sourceLineId: m.sourceLineId,
          reversalOfId: m.id,
          reasonCode: 'TRANSFER_CANCELLED',
          createdBy: p.userId,
        })),
        vnDay(),
      );
      await revalueAfterCancel(this.tx, originals, p.userId, 'TRANSFER_CANCELLED_REVALUE');
      reversed = originals.length;
    }
    await this.tx.transfer.update({
      where: { id },
      data: { status: 'CANCELLED', cancelledBy: p.userId, cancelReason: reason, version: { increment: 1 } },
    });
    const out = await this.load(id);
    await this.ao.recordAudit({
      action: 'transfer.cancel',
      resourceType: 'transfer',
      resourceId: id,
      reason,
      after: { code: out.code, from_status: r.status, reversed_movements: reversed },
    });
    return this.wire(out, await this.photos(out));
  }

  // ───────────────────────────── nội bộ ─────────────────────────────

  /** thêm dòng: chỉ định lô ⇒ một dòng; không ⇒ GỢI Ý lô theo hạn dùng tại nơi xuất (chỉ đọc, không khóa lô) */
  private async insertLines(id: string, fromId: string, l: TransferLineInput) {
    const sku = await this.tx.sku.findUnique({ where: { id: l.sku_id }, select: { id: true, saleUnitType: true } });
    if (!sku) throw invalid('Không tìm thấy mặt hàng', { field: 'sku_id' });
    const d = dims(sku.saleUnitType, l.requested_g, l.requested_units);
    if (d.primary === 'u' ? d.u <= 0 : d.g <= 0n)
      throw invalid(d.primary === 'u' ? 'Hàng đếm phải ghi số lượng' : 'Hàng cân phải ghi khối lượng (gam)', {
        field: d.primary === 'u' ? 'requested_units' : 'requested_g',
      });
    let parts: { batchId: string; g: bigint; u: number }[];
    if (l.batch_id) {
      const b = await this.tx.inventoryBatch.findUnique({ where: { id: l.batch_id }, select: { skuId: true } });
      const here = b
        ? await this.tx.stockBalance.findUnique({
            where: { locationId_batchId: { locationId: fromId, batchId: l.batch_id } },
          })
        : null;
      if (!b || !here || b.skuId !== sku.id)
        throw invalid('Không tìm thấy lô của mặt hàng ở nơi xuất', { field: 'batch_id' });
      parts = [{ batchId: l.batch_id, g: d.g, u: d.u }];
    } else {
      const picks = await suggestFefo(this.tx, {
        locationId: fromId,
        skuId: sku.id,
        qtyG: d.g,
        qtyUnits: d.u,
        purpose: 'TRANSFER',
      });
      parts = picks.map((x) => ({ batchId: x.batchId, g: x.qtyG, u: x.qtyUnits }));
    }
    if (sku.saleUnitType === 'PIECE_BY_WEIGHT' && parts.some((x) => x.u === 0)) {
      const bal = await this.balances(
        fromId,
        parts.map((x) => x.batchId),
      );
      if (parts.some((x) => x.u === 0 && (bal.get(x.batchId)?.u ?? 0) > 0))
        throw invalid('Hàng cân theo quả: lô còn số quả ở nơi xuất — ghi cả số quả cần chuyển', {
          field: 'requested_units',
        });
    }
    const existing = await this.tx.transferLine.findMany({
      where: { transferId: id },
      select: { batchId: true, lineNo: true },
    });
    if (existing.length + parts.length > MAX_LINES) throw invalid(`Một phiếu điều chuyển tối đa ${MAX_LINES} dòng`);
    let no = existing.reduce((m, x) => Math.max(m, x.lineNo), 0);
    for (const x of parts) {
      if (existing.some((e) => e.batchId === x.batchId))
        throw invalid('Lô đã có trên phiếu — sửa dòng thay vì thêm', { field: 'batch_id' });
      await this.tx.transferLine.create({
        data: {
          id: uuidv7(),
          transferId: id,
          lineNo: ++no,
          batchId: x.batchId,
          skuId: sku.id,
          requestedG: x.g,
          requestedUnits: x.u,
        },
      });
    }
  }

  /** vị trí "đang vận chuyển" của nơi nhận — trigger 0010 tạo cùng cửa hàng / kho và chặn lưu trữ / xóa / đổi loại */
  private async transitOf(to: Loc): Promise<string> {
    const hit = await this.tx.location.findFirst({
      where: {
        type: 'IN_TRANSIT',
        archivedAt: null,
        ...(to.storeId ? { storeId: to.storeId } : { warehouseId: to.warehouseId }),
      },
      select: { id: true },
    });
    if (!hit)
      throw new AppError('INVALID_STATE_TRANSITION', 'Nơi nhận thiếu vị trí "đang vận chuyển" — liên hệ quản trị');
    return hit.id;
  }

  private async balances(locationId: string, batchIds: string[]) {
    const rows = await this.tx.stockBalance.findMany({
      where: { locationId, batchId: { in: batchIds } },
      select: { batchId: true, onHandG: true, onHandUnits: true },
    });
    return new Map(rows.map((x) => [x.batchId, { g: x.onHandG, u: x.onHandUnits }]));
  }

  private async assertPair(fromId: string, toId: string): Promise<[Loc, Loc]> {
    if (fromId === toId) throw invalid('Nơi xuất và nơi nhận phải khác nhau', { field: 'to_location_id' });
    const ls = await this.tx.location.findMany({ where: { id: { in: [fromId, toId] } }, ...LOC });
    const from = ls.find((x) => x.id === fromId);
    const to = ls.find((x) => x.id === toId);
    if (!from) throw invalid('Không tìm thấy nơi xuất', { field: 'from_location_id' });
    if (!to) throw invalid('Không tìm thấy nơi nhận', { field: 'to_location_id' });
    for (const [x, f] of [
      [from, 'from_location_id'],
      [to, 'to_location_id'],
    ] as const)
      if (x.archivedAt || x.type === 'IN_TRANSIT')
        throw invalid('Vị trí đã lưu trữ hoặc là vị trí "đang vận chuyển"', { field: f });
    return [from, to];
  }

  private has(permission: string, loc: { storeId: string | null; warehouseId: string | null }) {
    return this.scope.hasLocation(permission, loc);
  }

  private async canRead(r: { fromLocation: Loc; toLocation: Loc }) {
    for (const code of READ)
      if ((await this.has(code, r.fromLocation)) || (await this.has(code, r.toLocation))) return true;
    return false;
  }

  /** bộ lọc vị trí đọc được (bất kỳ quyền điều chuyển nào); `null` = mọi vị trí */
  private async readableWhere(): Promise<Prisma.LocationWhereInput | null> {
    const stores = new Set<string>();
    const whs = new Set<string>();
    let allStores = false;
    let allWhs = false;
    for (const code of READ) {
      const st = await this.scope.stores(code);
      const wh = await this.scope.warehouses(code);
      if (st === 'ALL') allStores = true;
      else st.forEach((x) => stores.add(x));
      if (wh === 'ALL') allWhs = true;
      else wh.forEach((x) => whs.add(x));
    }
    if (allStores && allWhs) return null;
    return {
      OR: [
        allStores ? { storeId: { not: null } } : { storeId: { in: [...stores] } },
        allWhs ? { warehouseId: { not: null } } : { warehouseId: { in: [...whs] } },
      ],
    };
  }

  /** cửa hàng không tự trả hàng (Tiến chốt 2026-12-02): phiếu có nơi xuất là cửa hàng chỉ Master tạo / đổi */
  private assertFromAllowed(from: Loc) {
    if (from.storeId && !this.isMaster())
      throw new AppError('ACTION_FORBIDDEN', 'Chỉ Master được tạo phiếu xuất hàng từ cửa hàng');
  }

  /** soạn / xuất / hủy trước khi nhận: quyền xuất ở nơi xuất; xuất TỪ cửa hàng chỉ Master (Tiến chốt 2026-12-02) */
  private async requireShip(r: { fromLocation: Loc }) {
    if (r.fromLocation.storeId && !this.isMaster())
      throw new AppError('ACTION_FORBIDDEN', 'Chỉ Master được soạn / xuất / hủy phiếu xuất từ cửa hàng');
    if (!(await this.has('transfer:ship', r.fromLocation)))
      throw new AppError('ACTION_FORBIDDEN', 'Bạn không có quyền soạn / xuất / hủy ở nơi xuất');
  }

  private async lockAny(id: string) {
    const locked = await this.tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM core.transfers WHERE id = ${id}::uuid FOR UPDATE`;
    if (!locked.length) throw notFound();
    const r = await this.load(id);
    if (!(await this.canRead(r))) throw notFound();
    return r;
  }

  private async lockState(id: string, version: number, status: TransferRow['status']) {
    const r = await this.lockAny(id);
    if (r.status !== status)
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu không ở trạng thái phù hợp cho thao tác này', {
        status: r.status,
        expected: status,
      });
    if (r.version !== version) throw versionConflict(r.version);
    return r;
  }

  /** phiếu tạm: người có quyền tạo ở nơi xuất / nhận; đang soạn: người soạn (quyền xuất ở nơi xuất) */
  private async lockEditable(id: string, version: number | undefined, ...states: TransferRow['status'][]) {
    const r = await this.lockAny(id);
    if (!states.includes(r.status))
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu không còn sửa được ở trạng thái này', { status: r.status });
    if (version !== undefined && r.version !== version) throw versionConflict(r.version);
    this.assertFromAllowed(r.fromLocation); // phiếu xuất từ cửa hàng: chỉ Master soạn / sửa
    if (r.status === 'PICKING') await this.requireShip(r);
    else if (!(await this.has('transfer:create', r.fromLocation)) && !(await this.has('transfer:create', r.toLocation)))
      throw new AppError('ACTION_FORBIDDEN', 'Bạn không có quyền sửa phiếu điều chuyển này');
    return r;
  }

  private async after(id: string, action: string) {
    const r = await this.load(id);
    await this.audit(action, r);
    return this.wire(r, await this.photos(r));
  }

  private async photos(r: { id: string; lines: { id: string }[] }) {
    const links = await this.tx.fileLink.findMany({
      where: {
        OR: [
          { ownerType: 'transfer', ownerId: r.id },
          { ownerType: 'transfer_line', ownerId: { in: r.lines.map((l) => l.id) } },
        ],
      },
      select: { fileId: true, ownerType: true, ownerId: true, file: { select: { capturedAt: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return links.map((x) => ({
      fileId: x.fileId,
      ownerType: x.ownerType,
      ownerId: x.ownerId,
      capturedAt: x.file.capturedAt,
    }));
  }

  private load(id: string): Promise<TransferRow> {
    return this.tx.transfer.findUniqueOrThrow({ where: { id }, include: INCLUDE });
  }

  private audit(action: string, r: TransferRow, extra: Record<string, unknown> = {}) {
    return this.ao.recordAudit({
      action,
      resourceType: 'transfer',
      resourceId: r.id,
      after: {
        code: r.code,
        status: r.status,
        version: r.version,
        lines: r.lines.map((l) => ({
          batch: l.batch.code,
          requested_g: l.requestedG,
          shipped_g: l.shippedG,
          received_g: l.receivedG,
        })),
        ...extra,
      },
    });
  }

  private wire(
    r: TransferRow,
    photos?: { fileId: string; ownerType: string; ownerId: string; capturedAt: Date | null }[],
  ) {
    const overdue =
      r.status === 'IN_TRANSIT' &&
      ((r.shippedAt != null && r.shippedAt.getTime() < Date.now() - OVERDUE_HOURS * 3_600_000) ||
        (r.expectedAt != null && r.expectedAt.getTime() < Date.now()));
    const loc = (l: Loc) => ({
      id: l.id,
      code: l.code,
      name: l.name,
      store_id: l.storeId,
      warehouse_id: l.warehouseId,
    });
    return {
      id: r.id,
      code: r.code,
      status: r.status,
      version: r.version,
      from_location: loc(r.fromLocation),
      to_location: loc(r.toLocation),
      note: r.note,
      expected_at: r.expectedAt,
      overdue,
      created_by: { id: r.creator.id, name: r.creator.staff?.fullName ?? r.creator.email },
      created_at: r.createdAt,
      shipped_at: r.shippedAt,
      received_at: r.receivedAt,
      closed_at: r.closedAt,
      cancelled_at: r.cancelledAt,
      cancel_reason: r.cancelReason,
      ...(photos
        ? {
            photos: photos.map((x) => ({
              file_id: x.fileId,
              line_id: x.ownerType === 'transfer' ? null : x.ownerId,
              captured_at: x.capturedAt,
            })),
          }
        : {}),
      lines: r.lines.map((l) => ({
        id: l.id,
        line_no: l.lineNo,
        batch: {
          id: l.batch.id,
          code: l.batch.code,
          expiry_date: l.batch.expiryDate?.toISOString().slice(0, 10) ?? null,
        },
        sku: { id: l.sku.id, sku_code: l.sku.skuCode, name: l.sku.name, sale_unit_type: l.sku.saleUnitType },
        requested_g: Number(l.requestedG),
        requested_units: l.requestedUnits,
        shipped_g: num(l.shippedG),
        shipped_units: l.shippedUnits,
        received_g: num(l.receivedG),
        received_units: l.receivedUnits,
        variance_reason: l.varianceReason,
      })),
    };
  }
}

const notFound = () => new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy phiếu điều chuyển');
const invalid = (message: string, details: Record<string, unknown> = {}) =>
  new AppError('INVALID_REQUEST', message, details);
const versionConflict = (current: number) =>
  new AppError('VERSION_CONFLICT', 'Phiếu vừa được người khác sửa — tải lại rồi thử lại', {
    reason: 'VERSION',
    current_version: current,
  });
