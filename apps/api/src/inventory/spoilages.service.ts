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

const INCLUDE = {
  location: LOG_LOC,
  creator: LOG_CREATOR,
  stocktake: { select: { id: true, code: true, status: true } },
  lines: LOG_LINES,
} satisfies Prisma.SpoilageLogInclude;
type Row = Prisma.SpoilageLogGetPayload<{ include: typeof INCLUDE }>;

const norm = (r: Row): LogRow => ({ ...r, reason: r.reasonCode, recipient: null });

/** Phiếu hủy hàng (§5.9, T22) — CP06 lát 5. Lõi chung ở `StockLogsBase`. */
@Injectable()
export class SpoilagesService extends StockLogsBase {
  protected readonly kind: LogKind = {
    table: 'spoilage_logs',
    resource: 'spoilage',
    logOwner: 'spoilage_log',
    lineOwner: 'spoilage_line',
    prefix: 'HH',
    createPerm: 'spoilage:create',
    approvePerm: 'spoilage:approve',
    movement: 'SPOILAGE',
    photoRequired: true,
    label: 'phiếu hủy hàng',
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
    const r = await this.tx.spoilageLog.findUnique({ where: { id }, include: INCLUDE });
    return r ? norm(r) : null;
  }
  protected async listRows(w: { locationIds: Prisma.LocationWhereInput | null; q: LogListQuery }) {
    const { q } = w;
    const rows = await this.tx.spoilageLog.findMany({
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
    createdBy: string;
  }) {
    await this.tx.spoilageLog.create({
      data: {
        id: d.id,
        code: d.code,
        locationId: d.locationId,
        reasonCode: d.reason,
        note: d.note,
        createdBy: d.createdBy,
      },
    });
  }
  protected async patchHeader(id: string, d: HeaderPatch) {
    if (d.recipient !== undefined) throw invalid('Phiếu hủy không có người nhận', { field: 'recipient' });
    await this.tx.spoilageLog.update({
      where: { id },
      data: {
        ...(d.reason !== undefined ? { reasonCode: d.reason } : {}),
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
    await this.tx.spoilageLog.delete({ where: { id } });
  }
  protected async insertLine(logId: string, l: { id: string; batchId: string; skuId: string; g: bigint; u: number }) {
    await this.tx.spoilageLine.create({
      data: { id: l.id, spoilageId: logId, batchId: l.batchId, skuId: l.skuId, qtyG: l.g, qtyUnits: l.u },
    });
  }
  protected async patchLine(lineId: string, d: { qtyG?: bigint; qtyUnits?: number; valueAmount?: bigint | null }) {
    await this.tx.spoilageLine.update({ where: { id: lineId }, data: d });
  }
  protected async deleteLine(lineId: string) {
    await this.tx.spoilageLine.delete({ where: { id: lineId } });
  }
  protected async checkReason(reason: string, note: string | null | undefined) {
    const r = await this.tx.reasonCode.findFirst({
      where: { group: 'SPOILAGE', code: reason },
      select: { code: true, requiresNote: true },
    });
    if (!r) throw invalid('Lý do hủy không hợp lệ', { field: 'reason' });
    if (r.requiresNote && !note?.trim()) throw invalid('Lý do này cần ghi chú', { field: 'note' });
    return r.code;
  }
}
