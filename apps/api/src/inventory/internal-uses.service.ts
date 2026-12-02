import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';
import { escapeLike } from '../catalog/catalog-rules';
import { ApprovalLimitsService } from '../common/approval-limits.service';
import { AuditOutboxService, type Tx } from '../common/audit-outbox.service';
import type { RequestStore } from '../common/request-context';
import { ScopeService } from '../common/scope.service';
import type { Prisma } from '../generated/prisma/client';
import {
  type HeaderPatch,
  invalid,
  LOG_CREATOR,
  LOG_LINES,
  LOG_LOC,
  type LogKind,
  type LogListQuery,
  type LogRow,
  StockLogsBase,
} from './stock-logs.base';

/** mục đích xuất dùng nội bộ (§21.3.4) — "Khác" bắt buộc ghi chú; biếu tặng / nhân viên dùng bắt buộc người nhận */
export const INTERNAL_USE_PURPOSES: Readonly<Record<string, { label: string; recipient: boolean; note: boolean }>> = {
  DISPLAY: { label: 'Trưng bày / trang trí', recipient: false, note: false },
  PARTNER_GIFT: { label: 'Biếu tặng đối tác', recipient: true, note: false },
  STAFF_USE: { label: 'Nhân viên dùng', recipient: true, note: false },
  PHOTO_SAMPLE: { label: 'Làm mẫu chụp ảnh', recipient: false, note: false },
  OTHER: { label: 'Khác', recipient: false, note: true },
};

const INCLUDE = {
  location: LOG_LOC,
  creator: LOG_CREATOR,
  lines: LOG_LINES,
} satisfies Prisma.InternalUseLogInclude;
type Row = Prisma.InternalUseLogGetPayload<{ include: typeof INCLUDE }>;

const norm = (r: Row): LogRow => ({ ...r, reason: r.purpose, stocktake: null });

/**
 * Phiếu xuất dùng nội bộ (§21.3.4 — trưng bày, biếu tặng, nhân viên dùng, làm mẫu) — CP06 lát 5. Duyệt theo hạn mức như
 * phiếu hủy (`SPOILAGE_APPROVE`); ảnh tùy chọn; phát sinh `INTERNAL_USE` — báo cáo riêng, không gộp vào hao hụt / hủy.
 */
@Injectable()
export class InternalUsesService extends StockLogsBase {
  protected readonly kind: LogKind = {
    table: 'internal_use_logs',
    resource: 'internal_use',
    logOwner: 'internal_use_log',
    lineOwner: null,
    prefix: 'XD',
    createPerm: 'internal_use:create',
    approvePerm: 'internal_use:approve',
    movement: 'INTERNAL_USE',
    photoRequired: false,
    label: 'phiếu dùng nội bộ',
  };

  constructor(
    @Inject(TransactionHost) txHost: Tx,
    ao: AuditOutboxService,
    scope: ScopeService,
    limits: ApprovalLimitsService,
    cls: ClsService<RequestStore>,
  ) {
    super(txHost, ao, scope, limits, cls);
  }

  protected async loadRow(id: string) {
    const r = await this.tx.internalUseLog.findUnique({ where: { id }, include: INCLUDE });
    return r ? norm(r) : null;
  }
  protected async listRows(w: { locationIds: Prisma.LocationWhereInput | null; q: LogListQuery }) {
    const { q } = w;
    const rows = await this.tx.internalUseLog.findMany({
      where: {
        ...(w.locationIds ? { location: w.locationIds } : {}),
        ...(q.location_id ? { locationId: q.location_id } : {}),
        ...(q.status ? { status: q.status } : {}),
        ...(q.q ? { code: { contains: escapeLike(q.q.toUpperCase()) } } : {}),
        ...(q.after ? { id: { lt: q.after } } : {}),
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
      include: INCLUDE,
    });
    return rows.map(norm);
  }
  protected async insertHeader(d: {
    id: string;
    code: string;
    locationId: string;
    reason: string;
    note: string | null;
    recipient: string | null;
    createdBy: string;
  }) {
    this.checkRecipient(d.reason, d.recipient);
    await this.tx.internalUseLog.create({
      data: {
        id: d.id,
        code: d.code,
        locationId: d.locationId,
        purpose: d.reason,
        recipient: d.recipient,
        note: d.note,
        createdBy: d.createdBy,
      },
    });
  }
  protected async patchHeader(id: string, d: HeaderPatch) {
    if (d.reason !== undefined || d.recipient !== undefined) {
      const cur = await this.tx.internalUseLog.findUniqueOrThrow({
        where: { id },
        select: { purpose: true, recipient: true },
      });
      this.checkRecipient(d.reason ?? cur.purpose, d.recipient === undefined ? cur.recipient : d.recipient);
    }
    await this.tx.internalUseLog.update({
      where: { id },
      data: {
        ...(d.reason !== undefined ? { purpose: d.reason } : {}),
        ...(d.recipient !== undefined ? { recipient: d.recipient } : {}),
        ...(d.note !== undefined ? { note: d.note } : {}),
        ...(d.totalValue !== undefined ? { totalValue: d.totalValue } : {}),
        ...(d.status !== undefined ? { status: d.status } : {}),
        ...(d.approvedBy !== undefined ? { approvedBy: d.approvedBy } : {}),
        ...(d.completedBy !== undefined ? { completedBy: d.completedBy } : {}),
        ...(d.cancelledBy !== undefined ? { cancelledBy: d.cancelledBy } : {}),
        ...(d.cancelReason !== undefined ? { cancelReason: d.cancelReason } : {}),
        ...(d.bumpVersion ? { version: { increment: 1 } } : {}),
      },
    });
  }
  protected async deleteHeader(id: string) {
    await this.tx.internalUseLog.delete({ where: { id } });
  }
  protected async insertLine(logId: string, l: { id: string; batchId: string; skuId: string; g: bigint; u: number }) {
    await this.tx.internalUseLine.create({
      data: { id: l.id, internalUseId: logId, batchId: l.batchId, skuId: l.skuId, qtyG: l.g, qtyUnits: l.u },
    });
  }
  protected async patchLine(lineId: string, d: { qtyG?: bigint; qtyUnits?: number; valueAmount?: bigint | null }) {
    await this.tx.internalUseLine.update({ where: { id: lineId }, data: d });
  }
  protected async deleteLine(lineId: string) {
    await this.tx.internalUseLine.delete({ where: { id: lineId } });
  }
  protected checkReason(reason: string, note: string | null | undefined) {
    const p = INTERNAL_USE_PURPOSES[reason];
    if (!p) throw invalid('Mục đích không hợp lệ', { field: 'reason' });
    if (p.note && !note?.trim()) throw invalid('Mục đích "Khác" cần ghi chú', { field: 'note' });
    return Promise.resolve(reason);
  }
  private checkRecipient(purpose: string, recipient: string | null) {
    if (INTERNAL_USE_PURPOSES[purpose]?.recipient && !recipient?.trim())
      throw invalid('Mục đích này cần ghi người nhận', { field: 'recipient' });
  }
}
