import { ClsService } from 'nestjs-cls';
import { v7 as uuidv7 } from 'uuid';
import { stockBase, type SaleUnitType } from '../catalog/catalog-rules';
import type { Principal } from '../common/access';
import { ApprovalLimitsService } from '../common/approval-limits.service';
import { AuditOutboxService, type Tx } from '../common/audit-outbox.service';
import { AppError } from '../common/errors';
import type { RequestStore } from '../common/request-context';
import { ScopeService } from '../common/scope.service';
import { nextCodes, vnDay } from '../common/stock-db';
import { Prisma } from '../generated/prisma/client';
import { lockBatches, type MovementInput, postMovements } from './stock-ledger';
import { batchValue } from './valuation';

export const LOG_LOC = {
  select: { id: true, code: true, name: true, type: true, storeId: true, warehouseId: true, archivedAt: true },
} as const;
export const LOG_LINES = {
  orderBy: [{ sku: { skuCode: 'asc' as const } }, { id: 'asc' as const }],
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
};
export const LOG_CREATOR = { select: { id: true, email: true, staff: { select: { fullName: true } } } } as const;

type Loc = {
  id: string;
  code: string;
  name: string;
  type: string;
  storeId: string | null;
  warehouseId: string | null;
  archivedAt: Date | null;
};
export interface LogLine {
  id: string;
  batchId: string;
  skuId: string;
  qtyG: bigint;
  qtyUnits: number;
  valueAmount: bigint | null;
  batch: {
    id: string;
    code: string;
    expiryDate: Date | null;
    qtyInG: bigint;
    qtyInUnits: number;
    invoiceAmount: bigint | null;
    landedExtraAmount: bigint;
  };
  sku: { id: string; skuCode: string; name: string; saleUnitType: string };
}
/** dòng phiếu đã chuẩn hóa (phiếu hủy / phiếu dùng nội bộ) */
export interface LogRow {
  id: string;
  code: string;
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'COMPLETED' | 'CANCELLED';
  version: number;
  locationId: string;
  location: Loc;
  createdBy: string;
  creator: { id: string; email: string | null; staff: { fullName: string } | null };
  createdAt: Date;
  submittedAt: Date | null;
  approvedBy: string | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  /** phiếu hủy: mã lý do; phiếu dùng nội bộ: mã mục đích */
  reason: string;
  note: string | null;
  recipient: string | null;
  totalValue: bigint | null;
  /** phiếu hủy sinh từ kiểm kê ("hủy ngay") */
  stocktake: { id: string; code: string; status: string } | null;
  lines: LogLine[];
}
export interface HeaderPatch {
  reason?: string;
  note?: string | null;
  recipient?: string | null;
  totalValue?: bigint;
  status?: LogRow['status'];
  approvedBy?: string;
  completedBy?: string;
  cancelledBy?: string;
  cancelReason?: string;
  /** đổi trạng thái: tăng phiên bản trong CÙNG lệnh (phiếu đã hủy không cập nhật được nữa) */
  bumpVersion?: boolean;
}
export interface LineQty {
  batch_id?: string;
  qty_g?: number;
  qty_units?: number;
}
export interface LogCreate {
  location_id: string;
  reason: string;
  note?: string | null;
  recipient?: string | null;
  lines: LineQty[];
}
export interface LogListQuery {
  status?: LogRow['status'];
  location_id?: string;
  q?: string;
  limit: number;
  after?: string;
}

/** cấu hình theo loại phiếu */
export interface LogKind {
  table: 'spoilage_logs' | 'internal_use_logs';
  resource: 'spoilage' | 'internal_use';
  /** chủ ảnh: phiếu / dòng (dòng chỉ phiếu hủy) */
  logOwner: 'spoilage_log' | 'internal_use_log';
  lineOwner: 'spoilage_line' | null;
  prefix: 'HH' | 'XD';
  createPerm: string;
  approvePerm: string;
  movement: 'SPOILAGE' | 'INTERNAL_USE';
  /** §5.9: phiếu hủy bắt buộc ảnh chụp trực tiếp; dùng nội bộ ảnh tùy chọn (§21.3.4) */
  photoRequired: boolean;
  label: string;
}

const MAX_LINES = 200;
/** ảnh chứng từ hủy / dùng nội bộ: chụp trực tiếp bằng camera của ứng dụng (ADR-014) */
const PHOTO_KINDS = ['PHOTO_SPOILAGE'];
/** ảnh phải chụp trong 48 giờ trước khi gắn (không dùng ảnh cũ) */
const PHOTO_MAX_AGE_MS = 48 * 3_600_000;
const MAX_PHOTOS = 20;

/** chiều số lượng theo kiểu bán: hàng đếm ⇒ đơn vị; hàng cân theo quả ⇒ gam (+ số quả); hàng cân khác ⇒ gam */
export function qtyDims(t: string, g: number | undefined, u: number | undefined) {
  const base = stockBase(t as SaleUnitType);
  if (base === 'COUNT') {
    if (g) throw invalid('Hàng đếm ghi theo số đơn vị (không theo gam)', { field: 'qty_g' });
    if (!u) throw invalid('Cần số đơn vị lớn hơn 0', { field: 'qty_units' });
    return { g: 0n, u };
  }
  if (base === 'GRAM') {
    if (u && t !== 'PIECE_BY_WEIGHT') throw invalid('Hàng cân ghi theo gam', { field: 'qty_units' });
    if (!g) throw invalid('Cần số gam lớn hơn 0', { field: 'qty_g' });
    return { g: BigInt(g), u: t === 'PIECE_BY_WEIGHT' ? (u ?? 0) : 0 };
  }
  throw invalid('Mặt hàng dịch vụ không có tồn kho', { field: 'batch_id' });
}

/**
 * Lõi chung của phiếu hủy hàng (§5.9) và phiếu xuất dùng nội bộ (§21.3.4) — CP06 lát 5. Phiếu tạm → gửi duyệt (tính giá
 * trị theo giá vốn lô) → duyệt (người duyệt ≠ người tạo, quyền duyệt ở vị trí, trong hạn mức `SPOILAGE_APPROVE` — T22) ⇒
 * trừ kho. Hủy phiếu đã hoàn thành (Master) ⇒ bút toán đảo. Khóa: phiếu (FOR UPDATE) → lô (một lượt) → số dư → bộ đếm
 * mã lấy khi chưa giữ khóa lô.
 */
export abstract class StockLogsBase {
  constructor(
    protected readonly txHost: Tx,
    protected readonly ao: AuditOutboxService,
    protected readonly scope: ScopeService,
    protected readonly limits: ApprovalLimitsService,
    protected readonly cls: ClsService<RequestStore>,
  ) {}

  protected abstract readonly kind: LogKind;
  protected abstract loadRow(id: string): Promise<LogRow | null>;
  protected abstract listRows(where: {
    locationIds: Prisma.LocationWhereInput | null;
    q: LogListQuery;
  }): Promise<LogRow[]>;
  protected abstract insertHeader(d: {
    id: string;
    code: string;
    locationId: string;
    reason: string;
    note: string | null;
    recipient: string | null;
    createdBy: string;
  }): Promise<void>;
  protected abstract patchHeader(id: string, d: HeaderPatch): Promise<void>;
  protected abstract deleteHeader(id: string): Promise<void>;
  protected abstract insertLine(
    logId: string,
    l: { id: string; batchId: string; skuId: string; g: bigint; u: number },
  ): Promise<void>;
  protected abstract patchLine(
    lineId: string,
    d: { qtyG?: bigint; qtyUnits?: number; valueAmount?: bigint | null },
  ): Promise<void>;
  protected abstract deleteLine(lineId: string): Promise<void>;
  /** kiểm mã lý do / mục đích (+ ghi chú bắt buộc) — trả mã chuẩn */
  protected abstract checkReason(reason: string, note: string | null | undefined): Promise<string>;

  protected get tx() {
    return this.txHost.tx;
  }
  protected principal(): Principal {
    const p = this.cls.get('principal');
    if (!p) throw new AppError('AUTHENTICATION_REQUIRED', 'Cần đăng nhập');
    return p;
  }
  protected isMaster() {
    return this.principal().userType === 'MASTER';
  }

  // ───────────────────────────── đọc ─────────────────────────────

  async list(q: LogListQuery) {
    const rows = await this.listRows({ locationIds: await this.readableWhere(), q });
    const page = rows.slice(0, q.limit);
    return {
      items: await Promise.all(page.map((r) => this.wire(r, false))),
      next_after: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(id: string) {
    const r = await this.loadRow(id);
    if (!r || !(await this.canRead(r.location))) throw this.notFound();
    return this.wire(r, true);
  }

  // ───────────────────────────── phiếu tạm ─────────────────────────────

  async create(b: LogCreate) {
    const p = this.principal();
    const loc = await this.tx.location.findUnique({ where: { id: b.location_id }, ...LOG_LOC });
    if (!loc || !(await this.scope.hasLocation(this.kind.createPerm, loc)))
      throw invalid('Không tìm thấy vị trí trong phạm vi của bạn', { field: 'location_id' });
    if (loc.archivedAt || loc.type === 'IN_TRANSIT')
      throw invalid('Không lập phiếu ở vị trí đã lưu trữ hoặc vị trí "đang vận chuyển"', { field: 'location_id' });
    const reason = await this.checkReason(b.reason, b.note);
    if (b.lines.length > MAX_LINES) throw invalid(`Một phiếu tối đa ${MAX_LINES} dòng`);
    const ids = b.lines.map((l) => l.batch_id as string);
    if (new Set(ids).size !== ids.length) throw invalid('Một lô chỉ ghi một dòng', { field: 'lines' });
    const prepared = [];
    for (const l of b.lines) prepared.push(await this.prepareLine(loc.id, l));
    const id = uuidv7();
    const [code] = await nextCodes(this.tx, this.kind.prefix, 1); // chưa giữ khóa lô nào
    await this.insertHeader({
      id,
      code: code as string,
      locationId: loc.id,
      reason,
      note: b.note?.trim() || null,
      recipient: b.recipient?.trim() || null,
      createdBy: p.userId,
    });
    for (const l of prepared) await this.insertLine(id, { id: uuidv7(), ...l });
    const r = await this.load(id);
    await this.audit(`${this.kind.resource}.create`, r);
    return this.wire(r, true);
  }

  async update(id: string, version: number, b: { reason?: string; note?: string | null; recipient?: string | null }) {
    const r = await this.lockEditable(id, version);
    const reason =
      b.reason !== undefined || b.note !== undefined
        ? await this.checkReason(b.reason ?? r.reason, b.note === undefined ? r.note : b.note)
        : undefined;
    await this.patchHeader(id, {
      ...(reason !== undefined ? { reason } : {}),
      ...(b.note !== undefined ? { note: b.note?.trim() || null } : {}),
      ...(b.recipient !== undefined ? { recipient: b.recipient?.trim() || null } : {}),
    });
    return this.bump(id, `${this.kind.resource}.update`, {
      before: { reason: r.reason, note: r.note, recipient: r.recipient },
    });
  }

  async addLine(id: string, version: number, l: LineQty) {
    const r = await this.lockEditable(id, version);
    if (r.lines.some((x) => x.batchId === l.batch_id)) throw invalid('Lô đã có trên phiếu', { field: 'batch_id' });
    if (r.lines.length >= MAX_LINES) throw invalid(`Một phiếu tối đa ${MAX_LINES} dòng`);
    const p = await this.prepareLine(r.locationId, l);
    await this.insertLine(id, { id: uuidv7(), ...p });
    return this.bump(id, `${this.kind.resource}.line_add`, { batch: l.batch_id });
  }

  async updateLine(id: string, lineId: string, version: number, l: LineQty) {
    const r = await this.lockEditable(id, version);
    const x = r.lines.find((y) => y.id === lineId);
    if (!x) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng');
    const d = qtyDims(x.sku.saleUnitType, l.qty_g, l.qty_units);
    await this.patchLine(lineId, { qtyG: d.g, qtyUnits: d.u });
    return this.bump(id, `${this.kind.resource}.line_update`, {
      line: lineId,
      before: { qty_g: Number(x.qtyG), qty_units: x.qtyUnits },
      after: { qty_g: Number(d.g), qty_units: d.u },
    });
  }

  async removeLine(id: string, lineId: string, version: number) {
    const r = await this.lockEditable(id, version);
    if (!r.lines.some((y) => y.id === lineId)) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng');
    if (this.kind.lineOwner)
      await this.tx.fileLink.deleteMany({ where: { ownerType: this.kind.lineOwner, ownerId: lineId } });
    await this.deleteLine(lineId);
    return this.bump(id, `${this.kind.resource}.line_remove`, { line: lineId });
  }

  /** xóa phiếu tạm: người tạo hoặc người duyệt ở vị trí; phiếu hủy sinh từ kiểm kê chỉ xóa qua phiếu kiểm */
  async remove(id: string) {
    const r = await this.lockEditable(id, undefined);
    if (r.createdBy !== this.principal().userId && !(await this.canApproveAt(r.location)))
      throw new AppError('ACTION_FORBIDDEN', 'Chỉ người tạo hoặc người duyệt được xóa phiếu tạm');
    await this.unlinkAll(r);
    await this.deleteHeader(id);
    await this.audit(`${this.kind.resource}.delete`, r);
    return { id, deleted: true };
  }

  // ───────────────────────────── ảnh ─────────────────────────────

  /**
   * Gắn ảnh (§5.9 "ảnh chụp trực tiếp có watermark", ADR-014): file READY loại ảnh hủy hàng (chỉ nhận từ camera ứng
   * dụng), do CHÍNH người gắn tải lên, chụp trong 48 giờ, không trùng mã băm ảnh đã có (FR-INV-16), chưa gắn chứng từ nào.
   * Gắn được khi phiếu tạm hoặc chờ duyệt (người duyệt yêu cầu bổ sung ảnh).
   */
  async attachPhoto(id: string, version: number, fileId: string, lineId: string | undefined) {
    const p = this.principal();
    const r = await this.lockAny(id);
    if (r.status !== 'DRAFT' && r.status !== 'PENDING_APPROVAL')
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu đã hoàn thành / hủy — không gắn thêm ảnh', {
        status: r.status,
      });
    if (r.version !== version) throw versionConflict(r.version);
    if (!(await this.scope.hasLocation(this.kind.createPerm, r.location)) && !(await this.canApproveAt(r.location)))
      throw new AppError('ACTION_FORBIDDEN', 'Bạn không có quyền ở vị trí này');
    if (lineId !== undefined) {
      if (!this.kind.lineOwner) throw invalid('Phiếu này chỉ gắn ảnh cho cả phiếu', { field: 'line_id' });
      if (!r.lines.some((l) => l.id === lineId)) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng');
    }
    const f = await this.tx.file.findUnique({
      where: { id: fileId },
      select: {
        id: true,
        kind: true,
        status: true,
        createdBy: true,
        capturedAt: true,
        captureSource: true,
        duplicateOfId: true,
      },
    });
    // không phân biệt "không có" với "của người khác" (không dò được file của người khác)
    if (!f || f.createdBy !== p.userId)
      throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy file', { field: 'file_id' });
    if (f.status !== 'READY') throw invalid('File chưa tải lên xong (chưa hoàn tất)', { field: 'file_id' });
    if (!PHOTO_KINDS.includes(f.kind) || f.captureSource !== 'CAMERA')
      throw invalid('Cần ảnh chụp trực tiếp bằng camera của ứng dụng (loại ảnh hủy hàng)', { field: 'file_id' });
    const now = Date.now();
    if (!f.capturedAt || f.capturedAt.getTime() < now - PHOTO_MAX_AGE_MS || f.capturedAt.getTime() > now + 300_000)
      throw invalid('Ảnh phải có thời điểm chụp trong 48 giờ gần đây', { field: 'file_id' });
    if (f.duplicateOfId) throw invalid('Ảnh trùng một ảnh đã tải trước đó — chụp ảnh mới', { field: 'file_id' });
    if (await this.tx.fileLink.findFirst({ where: { fileId }, select: { fileId: true } }))
      throw invalid('Ảnh đã gắn vào chứng từ khác', { field: 'file_id' });
    if ((await this.photoCount(r)) >= MAX_PHOTOS) throw invalid(`Một phiếu tối đa ${MAX_PHOTOS} ảnh`);
    await this.tx.fileLink.create({
      data: {
        ownerType: lineId ? (this.kind.lineOwner as string) : this.kind.logOwner,
        ownerId: lineId ?? id,
        fileId,
        role: 'GOODS',
      },
    });
    return this.bump(id, `${this.kind.resource}.photo_add`, { file: fileId, line: lineId ?? null });
  }

  async detachPhoto(id: string, version: number, fileId: string) {
    const r = await this.lockEditable(id, version, true);
    const owners = [
      { ownerType: this.kind.logOwner, ownerId: id },
      ...(this.kind.lineOwner ? r.lines.map((l) => ({ ownerType: this.kind.lineOwner as string, ownerId: l.id })) : []),
    ];
    const d = await this.tx.fileLink.deleteMany({ where: { fileId, OR: owners } });
    if (!d.count) throw new AppError('RESOURCE_NOT_FOUND', 'Ảnh không gắn với phiếu này');
    return this.bump(id, `${this.kind.resource}.photo_remove`, { file: fileId });
  }

  // ───────────────────────────── gửi / duyệt / hủy ─────────────────────────────

  /** Gửi duyệt: có dòng, đủ ảnh (phiếu hủy), tính giá trị từng dòng theo giá vốn lô (§5.9). */
  async submit(id: string, version: number) {
    const r = await this.lockAny(id);
    if (r.status !== 'DRAFT')
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu không còn là phiếu tạm', { status: r.status });
    if (r.version !== version) throw versionConflict(r.version);
    await this.requireActor(r);
    await this.assertStocktakeDone(r);
    if (!r.lines.length) throw invalid('Phiếu chưa có dòng');
    if (this.kind.photoRequired && (await this.photoCount(r)) === 0)
      throw invalid('Phiếu hủy bắt buộc ít nhất một ảnh chụp trực tiếp', { field: 'photos' });
    const total = await this.valueLines(r);
    await this.patchHeader(id, {
      status: 'PENDING_APPROVAL',
      bumpVersion: true,
      ...(total != null ? { totalValue: total } : {}),
    });
    return this.bump(id, `${this.kind.resource}.submit`, { total_value: total?.toString() ?? null }, false);
  }

  async reject(id: string, version: number, reason: string) {
    const r = await this.lockState(id, version, 'PENDING_APPROVAL');
    await this.requireApprover(r);
    await this.patchHeader(id, { status: 'DRAFT', bumpVersion: true });
    const out = await this.load(id);
    await this.ao.recordAudit({
      action: `${this.kind.resource}.reject`,
      resourceType: this.kind.resource,
      resourceId: id,
      reason,
      after: { code: out.code, status: out.status },
    });
    return this.wire(out, true);
  }

  /**
   * Duyệt (T22): người duyệt ≠ người tạo, quyền duyệt ở vị trí, hạn mức `SPOILAGE_APPROVE` theo giá trị lớn hơn giữa lúc
   * gửi và lúc duyệt (giá lô có thể đổi khi chờ). Lượng mỗi dòng ≤ tồn dương của lô ở vị trí (kể cả cửa hàng — hủy / dùng
   * không làm âm tạm). Ghi phát sinh trừ kho.
   */
  async approve(id: string, version: number) {
    const p = this.principal();
    const r = await this.lockState(id, version, 'PENDING_APPROVAL');
    await this.requireApprover(r);
    if (r.createdBy === p.userId) throw new AppError('ACTION_FORBIDDEN', 'Người duyệt phải khác người tạo phiếu');
    await this.assertStocktakeDone(r);
    if (this.kind.photoRequired && (await this.photoCount(r)) === 0)
      throw invalid('Phiếu hủy bắt buộc ít nhất một ảnh chụp trực tiếp', { field: 'photos' });
    await lockBatches(
      this.tx,
      r.lines.map((l) => l.batchId),
    );
    const bal = await this.tx.stockBalance.findMany({
      where: { locationId: r.locationId, batchId: { in: r.lines.map((l) => l.batchId) } },
      select: { batchId: true, onHandG: true, onHandUnits: true },
    });
    const short = r.lines.filter((l) => {
      const b = bal.find((x) => x.batchId === l.batchId);
      return !b || l.qtyG > b.onHandG || l.qtyUnits > b.onHandUnits;
    });
    if (short.length)
      throw new AppError('STOCK_INSUFFICIENT', 'Lượng trên phiếu vượt tồn của lô ở vị trí này — trả về để sửa', {
        batches: short.map((l) => l.batch.code),
      });
    const now = r.lines.map((l) => batchValue(l.batch, l.sku.saleUnitType, l.qtyG, l.qtyUnits));
    const unknown = now.some((v) => v == null) || r.totalValue == null;
    const nowTotal = now.reduce<bigint>((a, v) => a + (v ?? 0n), 0n);
    const amount = r.totalValue != null && r.totalValue > nowTotal ? r.totalValue : nowTotal;
    const d = await this.limits.check(p, { action: 'SPOILAGE_APPROVE', ...(unknown ? {} : { amount }) });
    if (!d.allowed)
      throw new AppError('ACTION_FORBIDDEN', 'Giá trị phiếu vượt hạn mức duyệt của bạn — chuyển Master duyệt', {
        reason: d.reason,
        value: unknown ? null : amount.toString(),
      });
    await this.patchHeader(id, { status: 'COMPLETED', approvedBy: p.userId, completedBy: p.userId, bumpVersion: true });
    const ms: MovementInput[] = r.lines.map((l, i) => ({
      locationId: r.locationId,
      batchId: l.batchId,
      skuId: l.skuId,
      movementType: this.kind.movement,
      qtyG: -l.qtyG,
      qtyUnits: -l.qtyUnits,
      costAmount: now[i] == null ? null : -(now[i] as bigint),
      sourceType: this.kind.resource,
      sourceId: id,
      sourceLineId: l.id,
      reasonCode: r.reason,
      createdBy: p.userId,
    }));
    await postMovements(this.tx, ms, vnDay());
    const out = await this.load(id);
    await this.audit(`${this.kind.resource}.approve`, out, { value: unknown ? null : amount.toString() });
    return this.wire(out, true);
  }

  /** Hủy phiếu đã hoàn thành (chỉ Master): đảo mọi phát sinh — tồn quay về như trước. */
  async cancel(id: string, version: number, reason: string) {
    const p = this.principal();
    if (!this.isMaster())
      throw new AppError('ACTION_FORBIDDEN', `Chỉ Master được hủy ${this.kind.label} đã hoàn thành`);
    const r = await this.lockState(id, version, 'COMPLETED');
    await lockBatches(
      this.tx,
      r.lines.map((l) => l.batchId),
    );
    const originals = await this.tx.stockMovement.findMany({
      where: { sourceType: this.kind.resource, sourceId: id, reversalOfId: null, reversedBy: null },
      orderBy: { id: 'desc' },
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
        reasonCode: `${this.kind.movement}_CANCELLED`,
        createdBy: p.userId,
      })),
      vnDay(),
    );
    await this.patchHeader(id, { status: 'CANCELLED', cancelledBy: p.userId, cancelReason: reason, bumpVersion: true });
    const out = await this.load(id);
    await this.ao.recordAudit({
      action: `${this.kind.resource}.cancel`,
      resourceType: this.kind.resource,
      resourceId: id,
      reason,
      after: { code: out.code, reversed_movements: originals.length },
    });
    return this.wire(out, true);
  }

  // ───────────────────────────── nội bộ ─────────────────────────────

  /** lô có số dư dương ở vị trí (đọc, không khóa — khóa lúc duyệt) */
  private async prepareLine(locationId: string, l: LineQty) {
    if (!l.batch_id) throw invalid('Thiếu lô', { field: 'batch_id' });
    const b = await this.tx.stockBalance.findFirst({
      where: { locationId, batchId: l.batch_id },
      select: {
        onHandG: true,
        onHandUnits: true,
        batch: { select: { skuId: true, status: true, sku: { select: { saleUnitType: true } } } },
      },
    });
    if (!b || b.batch.status === 'WRITTEN_OFF' || (b.onHandG <= 0n && b.onHandUnits <= 0))
      throw invalid('Lô không còn tồn ở vị trí này', { field: 'batch_id' });
    const d = qtyDims(b.batch.sku.saleUnitType, l.qty_g, l.qty_units);
    if (d.g > b.onHandG || d.u > b.onHandUnits) throw invalid('Lượng vượt tồn của lô ở vị trí này', { field: 'qty_g' });
    return { batchId: l.batch_id, skuId: b.batch.skuId, g: d.g, u: d.u };
  }

  /** ghi giá trị từng dòng (phiếu còn tạm) — trả tổng, null nếu có lô chờ giá */
  private async valueLines(r: LogRow): Promise<bigint | null> {
    let total = 0n;
    let unknown = false;
    for (const l of r.lines) {
      const v = batchValue(l.batch, l.sku.saleUnitType, l.qtyG, l.qtyUnits);
      if (v == null) unknown = true;
      else total += v;
      await this.patchLine(l.id, { valueAmount: v });
    }
    return unknown ? null : total;
  }

  /** phiếu hủy sinh từ kiểm kê: chỉ gửi / duyệt khi phiếu kiểm đã hoàn thành hoặc đã hủy (tồn sổ đã chụp xong) */
  private async assertStocktakeDone(r: LogRow) {
    if (r.stocktake && r.stocktake.status !== 'COMPLETED' && r.stocktake.status !== 'CANCELLED')
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        `Phiếu hủy sinh từ phiếu kiểm ${r.stocktake.code} — gửi / duyệt sau khi phiếu kiểm hoàn thành`,
        { stocktake: r.stocktake.code },
      );
  }

  private async photoCount(r: LogRow) {
    return this.tx.fileLink.count({
      where: {
        OR: [
          { ownerType: this.kind.logOwner, ownerId: r.id },
          ...(this.kind.lineOwner
            ? [{ ownerType: this.kind.lineOwner, ownerId: { in: r.lines.map((l) => l.id) } }]
            : []),
        ],
      },
    });
  }
  private async unlinkAll(r: LogRow) {
    if (this.kind.lineOwner)
      await this.tx.fileLink.deleteMany({
        where: { ownerType: this.kind.lineOwner, ownerId: { in: r.lines.map((l) => l.id) } },
      });
    await this.tx.fileLink.deleteMany({ where: { ownerType: this.kind.logOwner, ownerId: r.id } });
  }

  protected async canRead(loc: Loc) {
    return (await this.scope.hasLocation(this.kind.createPerm, loc)) || (await this.canApproveAt(loc));
  }
  protected async canApproveAt(loc: Loc) {
    return this.isMaster() || (await this.scope.hasLocation(this.kind.approvePerm, loc));
  }
  private async requireApprover(r: LogRow) {
    if (!(await this.canApproveAt(r.location)))
      throw new AppError('ACTION_FORBIDDEN', `Bạn không có quyền duyệt ${this.kind.label} ở vị trí này`);
  }
  private async requireActor(r: LogRow) {
    if (!(await this.scope.hasLocation(this.kind.createPerm, r.location)) && !(await this.canApproveAt(r.location)))
      throw new AppError('ACTION_FORBIDDEN', 'Bạn không có quyền ở vị trí này');
  }

  private async readableWhere(): Promise<Prisma.LocationWhereInput | null> {
    const stores = new Set<string>();
    const whs = new Set<string>();
    let allStores = false;
    let allWhs = false;
    for (const code of [this.kind.createPerm, this.kind.approvePerm]) {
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

  protected async lockAny(id: string) {
    const locked = await this.tx.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT id FROM core.${Prisma.raw(this.kind.table)} WHERE id = ${id}::uuid FOR UPDATE`,
    );
    if (!locked.length) throw this.notFound();
    const r = await this.load(id);
    if (!(await this.canRead(r.location))) throw this.notFound();
    return r;
  }
  private async lockState(id: string, version: number, status: LogRow['status']) {
    const r = await this.lockAny(id);
    if (r.status !== status)
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu không ở trạng thái phù hợp cho thao tác này', {
        status: r.status,
        expected: status,
      });
    if (r.version !== version) throw versionConflict(r.version);
    return r;
  }
  /** phiếu tạm sửa được; phiếu hủy sinh từ kiểm kê chỉ sửa qua phiếu kiểm (giữ khớp lượng "hủy ngay") — trừ gỡ ảnh */
  private async lockEditable(id: string, version: number | undefined, photosOnly = false) {
    const r = await this.lockAny(id);
    if (r.status !== 'DRAFT')
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu không còn là phiếu tạm', { status: r.status });
    if (version !== undefined && r.version !== version) throw versionConflict(r.version);
    if (r.stocktake && !photosOnly)
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        `Phiếu hủy sinh từ phiếu kiểm ${r.stocktake.code} — sửa / xóa lượng hủy trên phiếu kiểm`,
        { stocktake: r.stocktake.code },
      );
    await this.requireActor(r);
    return r;
  }

  private async bumpRow(id: string) {
    await this.tx.$executeRaw(
      Prisma.sql`UPDATE core.${Prisma.raw(this.kind.table)} SET version = version + 1 WHERE id = ${id}::uuid`,
    );
    return this.load(id);
  }
  private async bump(id: string, action: string, extra: Record<string, unknown> = {}, inc = true) {
    const r = inc ? await this.bumpRow(id) : await this.load(id);
    await this.audit(action, r, extra);
    return this.wire(r, true);
  }
  protected async load(id: string): Promise<LogRow> {
    const r = await this.loadRow(id);
    if (!r) throw this.notFound();
    return r;
  }
  private audit(action: string, r: LogRow, extra: Record<string, unknown> = {}) {
    return this.ao.recordAudit({
      action,
      resourceType: this.kind.resource,
      resourceId: r.id,
      after: { code: r.code, status: r.status, version: r.version, lines: r.lines.length, ...extra },
    });
  }
  protected notFound() {
    return new AppError('RESOURCE_NOT_FOUND', `Không tìm thấy ${this.kind.label}`);
  }

  private async wire(r: LogRow, withLines: boolean) {
    const links = await this.tx.fileLink.findMany({
      where: {
        OR: [
          { ownerType: this.kind.logOwner, ownerId: r.id },
          ...(this.kind.lineOwner
            ? [{ ownerType: this.kind.lineOwner, ownerId: { in: r.lines.map((l) => l.id) } }]
            : []),
        ],
      },
      select: { ownerType: true, ownerId: true, file: { select: { id: true, capturedAt: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return {
      id: r.id,
      code: r.code,
      status: r.status,
      version: r.version,
      location: {
        id: r.location.id,
        code: r.location.code,
        name: r.location.name,
        store_id: r.location.storeId,
        warehouse_id: r.location.warehouseId,
      },
      reason: r.reason,
      note: r.note,
      recipient: r.recipient,
      total_value: r.totalValue == null ? null : Number(r.totalValue),
      stocktake: r.stocktake ? { id: r.stocktake.id, code: r.stocktake.code } : null,
      created_by: { id: r.creator.id, name: r.creator.staff?.fullName ?? r.creator.email },
      created_at: r.createdAt,
      submitted_at: r.submittedAt,
      approved_by: r.approvedBy,
      completed_at: r.completedAt,
      cancelled_at: r.cancelledAt,
      cancel_reason: r.cancelReason,
      photos: links.map((x) => ({
        file_id: x.file.id,
        line_id: x.ownerType === this.kind.logOwner ? null : x.ownerId,
        captured_at: x.file.capturedAt,
      })),
      ...(withLines
        ? {
            lines: r.lines.map((l) => ({
              id: l.id,
              batch: {
                id: l.batch.id,
                code: l.batch.code,
                expiry_date: l.batch.expiryDate?.toISOString().slice(0, 10) ?? null,
              },
              sku: { id: l.sku.id, sku_code: l.sku.skuCode, name: l.sku.name, sale_unit_type: l.sku.saleUnitType },
              qty_g: Number(l.qtyG),
              qty_units: l.qtyUnits,
              value_amount: l.valueAmount == null ? null : Number(l.valueAmount),
            })),
          }
        : { line_count: r.lines.length }),
    };
  }
}

export const invalid = (message: string, details: Record<string, unknown> = {}) =>
  new AppError('INVALID_REQUEST', message, details);
const versionConflict = (current: number) =>
  new AppError('VERSION_CONFLICT', 'Phiếu vừa được người khác sửa — tải lại rồi thử lại', {
    reason: 'VERSION',
    current_version: current,
  });
