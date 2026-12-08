import { revalueAfterCancel } from './cost-posting';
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
import type { ObjectStorage } from '../infra/object-storage.service';
import { assertEvidencePhoto, evidenceDownloadUrl, MAX_PHOTOS } from './evidence-photo';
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
  totalValue?: bigint | null;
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
    const items = [];
    for (const r of page) items.push(await this.wire(r, false)); // tuần tự: một kết nối giao dịch
    return {
      items,
      next_after: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(id: string) {
    const r = await this.loadRow(id);
    if (!r || !(await this.canRead(r.location))) throw this.notFound();
    return this.wire(r, true);
  }

  /** đường dẫn tải ảnh gắn trên phiếu (người đọc được phiếu — kể cả người duyệt xem ảnh nhân viên chụp) */
  async photoUrl(id: string, fileId: string, storage: ObjectStorage) {
    const r = await this.loadRow(id);
    if (!r || !(await this.canRead(r.location))) throw this.notFound();
    return evidenceDownloadUrl(this.tx, storage, fileId, [
      { ownerType: this.kind.logOwner, ownerIds: [r.id] },
      ...(this.kind.lineOwner ? [{ ownerType: this.kind.lineOwner, ownerIds: r.lines.map((l) => l.id) }] : []),
    ]);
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
    await this.audit(`${this.kind.resource}.create`, r, { items: this.auditLines(r) });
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
    return this.bump(id, `${this.kind.resource}.line_add`, { batch: l.batch_id, qty_g: Number(p.g), qty_units: p.u });
  }

  async updateLine(id: string, lineId: string, version: number, l: LineQty) {
    const r = await this.lockEditable(id, version);
    const x = r.lines.find((y) => y.id === lineId);
    if (!x) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng');
    const d = await this.prepareLine(r.locationId, { batch_id: x.batchId, qty_g: l.qty_g, qty_units: l.qty_units });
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

  /**
   * xóa phiếu tạm: người tạo hoặc người duyệt ở vị trí. Phiếu hủy sinh từ kiểm kê: khi phiếu kiểm còn mở chỉ xóa qua phiếu
   * kiểm; phiếu kiểm đã bị Master hủy mà phiếu hủy còn kẹt ở phiếu tạm (duyệt không được vì vượt tồn) ⇒ xóa được ở đây (CP06
   * lát 7 — trước đó không có đường gỡ). Phiếu kiểm đã HOÀN THÀNH thì không: số đếm đã trừ phần hủy, xóa sẽ làm sổ thừa hàng
   * — phải gửi / duyệt phiếu hủy.
   */
  async remove(id: string) {
    const r = await this.lockEditable(id, undefined, false, false, true);
    if (r.createdBy !== this.principal().userId && !(await this.canApproveAt(r.location)))
      throw new AppError('ACTION_FORBIDDEN', 'Chỉ người tạo hoặc người duyệt được xóa phiếu tạm');
    await this.unlinkAll(r);
    await this.deleteHeader(id);
    await this.audit(`${this.kind.resource}.delete`, r, {
      items: this.auditLines(r),
      stocktake: r.stocktake?.code ?? null,
    });
    return { id, deleted: true };
  }

  /**
   * Lấy phiếu tạm để CHUYỂN thành chứng từ khác (ví dụ phiếu hủy "lỗi từ nhà cung cấp" ⇒ phiếu trả — lát 7b): khóa phiếu,
   * đúng phiên bản, người tạo hoặc người duyệt ở vị trí (như xóa phiếu tạm). Phiếu sinh từ kiểm kê không chuyển (số đếm đã
   * tách phần hủy — chỉ xử lý qua phiếu kiểm).
   */
  protected async takeDraft(id: string, version: number) {
    const r = await this.lockEditable(id, version, false, false);
    if (r.createdBy !== this.principal().userId && !(await this.canApproveAt(r.location)))
      throw new AppError('ACTION_FORBIDDEN', 'Chỉ người tạo hoặc người duyệt được chuyển phiếu tạm');
    return r;
  }

  /** chuyển ảnh bằng chứng sang chứng từ mới (không mất ảnh), xóa phiếu tạm, ghi nhật ký */
  protected async dropDraftMovingPhotos(
    r: LogRow,
    to: { ownerType: string; ownerId: string },
    action: string,
    extra: Record<string, unknown>,
  ) {
    const links = await this.tx.fileLink.findMany({
      where: {
        OR: [
          { ownerType: this.kind.logOwner, ownerId: r.id },
          ...(this.kind.lineOwner
            ? [{ ownerType: this.kind.lineOwner, ownerId: { in: r.lines.map((l) => l.id) } }]
            : []),
        ],
      },
      select: { fileId: true },
      orderBy: { createdAt: 'asc' },
    });
    await this.unlinkAll(r);
    for (const fileId of [...new Set(links.map((l) => l.fileId))])
      await this.tx.fileLink.create({ data: { ownerType: to.ownerType, ownerId: to.ownerId, fileId, role: 'GOODS' } });
    await this.deleteHeader(r.id);
    await this.audit(action, r, { items: this.auditLines(r), photos_moved: links.length, ...extra });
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
    // chỉ người tạo gắn ảnh (người duyệt không tự cung cấp bằng chứng cho phiếu mình duyệt)
    if (r.createdBy !== p.userId) throw new AppError('ACTION_FORBIDDEN', 'Chỉ người tạo phiếu được gắn ảnh');
    if (lineId !== undefined) {
      if (!this.kind.lineOwner) throw invalid('Phiếu này chỉ gắn ảnh cho cả phiếu', { field: 'line_id' });
      if (!r.lines.some((l) => l.id === lineId)) throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy dòng');
    }
    await assertEvidencePhoto(this.tx, p.userId, fileId, PHOTO_KINDS, 'loại ảnh hủy hàng');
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
    if (r.createdBy !== this.principal().userId) throw new AppError('ACTION_FORBIDDEN', 'Chỉ người tạo được gửi phiếu');
    await this.assertStocktakeDone(r);
    if (!r.lines.length) throw invalid('Phiếu chưa có dòng');
    if (this.kind.photoRequired && (await this.photoCount(r)) === 0)
      throw invalid('Phiếu hủy bắt buộc ít nhất một ảnh chụp trực tiếp', { field: 'photos' });
    const total = await this.valueLines(r);
    await this.patchHeader(id, {
      status: 'PENDING_APPROVAL',
      bumpVersion: true,
      totalValue: total, // null khi có lô chờ giá (ghi đè tổng của lần gửi trước)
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
    if (r.stocktake) {
      const st = await this.tx.stocktake.findUniqueOrThrow({
        where: { id: r.stocktake.id },
        select: { createdBy: true, lines: { where: { countedBy: p.userId }, select: { id: true }, take: 1 } },
      });
      if (st.createdBy === p.userId || st.lines.length)
        throw new AppError(
          'ACTION_FORBIDDEN',
          'Người duyệt không được là người tạo / người đếm phiếu kiểm sinh ra phiếu hủy',
        );
    }
    if (await this.photoUploadedBy(r, p.userId))
      throw new AppError('ACTION_FORBIDDEN', 'Người duyệt không được là người cung cấp ảnh của phiếu');
    await this.assertStocktakeDone(r);
    if (this.kind.photoRequired && (await this.photoCount(r)) === 0)
      throw invalid('Phiếu hủy bắt buộc ít nhất một ảnh chụp trực tiếp', { field: 'photos' });
    await lockBatches(
      this.tx,
      r.lines.map((l) => l.batchId),
    );
    // Lô đã đếm trong một phiếu kiểm còn mở (không phải phiếu kiểm sinh ra phiếu này):
    //  - phiếu lập SAU lúc đếm: hàng có thể đã rời kệ TRƯỚC lúc đếm (chụp ảnh, lập phiếu sau) ⇒ số đếm đã thiếu sẵn,
    //    duyệt nữa là trừ hai lần ⇒ chặn: dùng "hủy ngay" trên phiếu kiểm hoặc chờ phiếu kiểm xong;
    //  - khe tranh chấp: lượt đếm commit trong lúc ta chờ khóa lô ⇒ counted_at ≥ now() của ta, phát sinh của ta
    //    (created_at = now() đầu giao dịch) sẽ trông như "trước lúc đếm" và lọt kiểm tra đếm lại ⇒ chặn, duyệt lại.
    //  Phiếu lập TRƯỚC lúc đếm vẫn duyệt được; phiếu kiểm sau đó bị bắt đếm lại (assertNoPriorLogs).
    //  Phiếu lập sau lúc đếm mà phiếu kiểm đã HOÀN THÀNH sau lúc lập phiếu: sổ đã chốt theo số đếm (có thể đã thiếu
    //  phần này) ⇒ không bao giờ duyệt được; Master xử lý (giới hạn cố hữu: hệ thống không biết lúc hàng rời kệ).
    const hits = await this.tx.$queryRaw<{ open: boolean }[]>`
      SELECT s.status <> 'COMPLETED' AS open FROM core.stocktake_lines l
        JOIN core.stocktakes s ON s.id = l.stocktake_id
        CROSS JOIN (SELECT created_at FROM core.${Prisma.raw(this.kind.table)} WHERE id = ${r.id}::uuid) d
       WHERE s.location_id = ${r.locationId}::uuid
         AND s.id IS DISTINCT FROM ${r.stocktake?.id ?? null}::uuid
         AND l.batch_id = ANY(${r.lines.map((l) => l.batchId)}::uuid[]) AND l.counted_at IS NOT NULL
         AND (
           (s.status IN ('DRAFT', 'PENDING_APPROVAL') AND (l.counted_at >= now() OR l.counted_at <= d.created_at))
           OR (s.status = 'COMPLETED' AND l.counted_at <= d.created_at AND s.completed_at > d.created_at)
         )`;
    if (hits.some((h) => h.open))
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        'Lô đã được đếm trong phiếu kiểm kê đang mở — dùng "hủy ngay" trên phiếu kiểm hoặc chờ phiếu kiểm xong',
      );
    if (hits.length)
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        'Phiếu lập sau lúc đếm của một phiếu kiểm kê đã chốt sổ — số đếm có thể đã gồm phần này; nhờ Master xử lý',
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
    // giá lô đọc lại SAU khóa lô (giá có thể vừa đổi khi chờ khóa)
    const prices = new Map(
      (
        await this.tx.inventoryBatch.findMany({
          where: { id: { in: r.lines.map((l) => l.batchId) } },
          select: { id: true, qtyInG: true, qtyInUnits: true, invoiceAmount: true, landedExtraAmount: true },
        })
      ).map((b) => [b.id, b]),
    );
    const now = r.lines.map((l) =>
      batchValue(prices.get(l.batchId) ?? l.batch, l.sku.saleUnitType, l.qtyG, l.qtyUnits),
    );
    const unknown = now.some((v) => v == null) || r.totalValue == null;
    const nowTotal = now.reduce<bigint>((a, v) => a + (v ?? 0n), 0n);
    const amount = r.totalValue != null && r.totalValue > nowTotal ? r.totalValue : nowTotal;
    const d = await this.limits.check(p, { action: 'SPOILAGE_APPROVE', ...(unknown ? {} : { amount }) });
    if (!d.allowed)
      throw new AppError('ACTION_FORBIDDEN', 'Giá trị phiếu vượt hạn mức duyệt của bạn — chuyển Master duyệt', {
        reason: d.reason,
        // giá trị chia cho lượng ra giá nhập ⇒ chỉ trả khi được xem giá
        value: unknown || !p.permissions.has('purchase_price:read') ? null : amount.toString(),
      });
    // dòng hạn mức đòi mã PIN / ghi chú lúc duyệt: chưa hỗ trợ ở đây ⇒ không cho duyệt (không bỏ qua yêu cầu)
    if (d.requiresPin || d.requiresNote)
      throw new AppError(
        'ACTION_FORBIDDEN',
        'Hạn mức của bạn đòi xác nhận mã PIN / ghi chú — chưa hỗ trợ, chuyển Master duyệt',
        {
          reason: 'CONFIRMATION_REQUIRED',
        },
      );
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
    await revalueAfterCancel(this.tx, originals, p.userId, `${this.kind.movement}_CANCELLED_REVALUE`);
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
        batch: { select: { skuId: true, status: true, sku: { select: { saleUnitType: true } } } },
      },
    });
    // lúc lập chỉ kiểm lô có ở vị trí — KHÔNG so lượng với tồn (lỗi "vượt tồn" là câu hỏi dò tồn sổ, phá đếm mù); lượng
    // kiểm dưới khóa lô lúc duyệt
    if (!b || b.batch.status === 'WRITTEN_OFF') throw invalid('Lô không có ở vị trí này', { field: 'batch_id' });
    const d = qtyDims(b.batch.sku.saleUnitType, l.qty_g, l.qty_units);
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
  private auditLines(r: LogRow) {
    return r.lines.map((l) => ({ batch: l.batch.code, qty_g: Number(l.qtyG), qty_units: l.qtyUnits }));
  }
  private async photoUploadedBy(r: LogRow, userId: string) {
    const n = await this.tx.fileLink.count({
      where: {
        file: { createdBy: userId },
        OR: [
          { ownerType: this.kind.logOwner, ownerId: r.id },
          ...(this.kind.lineOwner
            ? [{ ownerType: this.kind.lineOwner, ownerId: { in: r.lines.map((l) => l.id) } }]
            : []),
        ],
      },
    });
    return n > 0;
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
  /**
   * Phiếu tạm sửa được — CHỈ người tạo sửa nội dung / ảnh và gửi (người duyệt chỉ trả về / duyệt / xóa): người duyệt sửa
   * phiếu của người khác rồi tự gửi, tự duyệt sẽ vô hiệu "người tạo ≠ người duyệt" (review bảo mật lát 5).
   */
  private async lockEditable(
    id: string,
    version: number | undefined,
    photosOnly = false,
    creatorOnly = true,
    cancelledStocktakeOk = false,
  ) {
    const r = await this.lockAny(id);
    if (r.status !== 'DRAFT')
      throw new AppError('INVALID_STATE_TRANSITION', 'Phiếu không còn là phiếu tạm', { status: r.status });
    if (version !== undefined && r.version !== version) throw versionConflict(r.version);
    if (r.stocktake && !photosOnly && !(cancelledStocktakeOk && r.stocktake.status === 'CANCELLED'))
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        `Phiếu hủy sinh từ phiếu kiểm ${r.stocktake.code} — sửa / xóa lượng hủy trên phiếu kiểm`,
        { stocktake: r.stocktake.code },
      );
    await this.requireActor(r);
    if (creatorOnly && r.createdBy !== this.principal().userId)
      throw new AppError('ACTION_FORBIDDEN', 'Chỉ người tạo được sửa / gửi phiếu — người duyệt trả về hoặc xóa');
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
    const seeValue = this.principal().permissions.has('purchase_price:read');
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
      // giá trị = giá vốn lô × lượng ⇒ chia ra được giá nhập: chỉ người xem được giá nhập (SPEC §2 — cửa hàng trưởng không
      // thấy giá nhập); hạn mức duyệt vẫn kiểm ở máy chủ theo giá trị thật
      can_see_value: seeValue,
      total_value: seeValue && r.totalValue != null ? Number(r.totalValue) : null,
      stocktake: r.stocktake ? { id: r.stocktake.id, code: r.stocktake.code } : null,
      created_by: { id: r.creator.id, name: r.creator.staff?.fullName ?? null },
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
              value_amount: seeValue && l.valueAmount != null ? Number(l.valueAmount) : null,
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
