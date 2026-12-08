import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { MasterOnly, RequirePermission } from '../common/access';
import { ZodPipe } from '../common/zod.pipe';
import { optText, text, uuid } from '../org/org-fields';
import { ALLOCATION_METHODS, COST_PAYERS } from './allocation';
import { ObjectStorage } from '../infra/object-storage.service';
import { DOC_STATUSES, QC_RESULTS, ReceiptsService } from './receipts.service';

const int = (min: number, max: number) => z.number().int().min(min).max(max);
/** ngày thật (2026-02-31 bị từ chối) dạng năm-tháng-ngày */
const isoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'ngày dạng năm-tháng-ngày, ví dụ 2026-12-01')
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'ngày không có thật');
const price = int(1, 1_000_000_000).nullable().optional();
const lineFields = {
  sku_id: uuid,
  sku_unit_id: uuid.nullable().optional(),
  container_type_id: uuid.nullable().optional(),
  containers: int(0, 100_000).optional(),
  container_tare_g: int(0, 100_000).optional(),
  gross_g: int(0, 100_000_000).optional(),
  units: int(0, 10_000_000).nullable().optional(),
  avg_piece_g: int(1, 100_000).nullable().optional(),
  brix_x10: z.array(int(0, 400)).max(3).optional(),
  ripeness_stage: int(1, 5).nullable().optional(),
  qc_result: z.enum(QC_RESULTS).optional(),
  rejected_g: int(0, 100_000_000).optional(),
  rejected_units: int(0, 10_000_000).optional(),
  reject_reason: optText(500),
  invoice_price_per_kg: price,
  invoice_price_per_unit: price,
  expiry_date: isoDay.nullable().optional(),
};
const Line = z.object(lineFields).strict();
const version = int(0, 2_000_000_000);
const ReceiptCreate = z
  .object({
    supplier_id: uuid,
    location_id: uuid,
    received_at: z.string().datetime({ offset: true }).optional(),
    invoice_ref: optText(64),
    note: optText(2000),
    lines: z.array(Line).max(500).optional(),
  })
  .strict();
const ReceiptUpdate = z
  .object({
    version,
    supplier_id: uuid.optional(),
    location_id: uuid.optional(),
    received_at: z.string().datetime({ offset: true }).optional(),
    invoice_ref: optText(64),
    note: optText(2000),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 1, 'cần ít nhất một trường cần sửa');
const LineAdd = z.object({ version, line: Line }).strict();
const PhotoAdd = z
  .object({ version, file_id: uuid, line_id: uuid.optional(), role: z.enum(['GOODS', 'DOCUMENT']).default('GOODS') })
  .strict();
const LineUpdate = z
  .object({ version, line: z.object(lineFields).partial().strict() })
  .strict()
  .refine((b) => Object.keys(b.line).length > 0, 'cần ít nhất một trường cần sửa');
const Shares = z
  .array(z.object({ line_id: uuid, amount: int(0, 1_000_000_000_000) }).strict())
  .min(1)
  .max(500);
const Complete = z
  .object({
    version,
    manual_allocations: z
      .array(z.object({ entry_id: uuid, shares: Shares }).strict())
      .max(50)
      .optional(),
  })
  .strict();
const CostAdd = z
  .object({
    version,
    entry_id: uuid,
    type_code: z.string().regex(/^[A-Z][A-Z0-9_]{0,31}$/, 'mã loại chi phí'),
    amount: int(1, 1_000_000_000_000),
    method: z.enum(ALLOCATION_METHODS).optional(),
    payer: z.enum(COST_PAYERS).optional(),
    note: optText(500),
    manual_shares: Shares.optional(),
  })
  .strict();
const CostReverse = z.object({ reason: text(500).pipe(z.string().min(3, 'lý do tối thiểu 3 ký tự')) }).strict();
const Cancel = z.object({ version, reason: text(500).pipe(z.string().min(3, 'lý do tối thiểu 3 ký tự')) }).strict();
const ReceiptList = z
  .object({
    status: z.enum(DOC_STATUSES).optional(),
    supplier_id: uuid.optional(),
    location_id: uuid.optional(),
    created_by: uuid.optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    q: text(64).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    after: uuid.optional(),
  })
  .strict();

/**
 * /v1/admin/receipts — phiếu nhận hàng nhà cung cấp (CP05 lát 2, SPEC §5.3, §21.3.2). Dùng chung cho web quản lý và app
 * nhân viên kho (NC-34). Hủy phiếu đã hoàn thành: chỉ Master (NC-36).
 */
@Controller('admin/receipts')
export class ReceiptsController {
  constructor(
    private readonly receipts: ReceiptsService,
    private readonly storage: ObjectStorage,
  ) {}

  @RequirePermission('receipt:read')
  @Get()
  list(@Query(new ZodPipe(ReceiptList)) q: z.infer<typeof ReceiptList>) {
    return this.receipts.list(q);
  }

  @RequirePermission('receipt:create')
  @Post()
  create(@Body(new ZodPipe(ReceiptCreate)) b: z.infer<typeof ReceiptCreate>) {
    return this.receipts.create(b);
  }

  @RequirePermission('receipt:read')
  @Get(':id')
  get(@Param('id', new ZodPipe(uuid)) id: string) {
    return this.receipts.get(id);
  }

  @RequirePermission('receipt:create')
  @Patch(':id')
  update(
    @Param('id', new ZodPipe(uuid)) id: string,
    @Body(new ZodPipe(ReceiptUpdate)) b: z.infer<typeof ReceiptUpdate>,
  ) {
    return this.receipts.update(id, b);
  }

  @RequirePermission('receipt:create')
  @Delete(':id')
  remove(@Param('id', new ZodPipe(uuid)) id: string) {
    return this.receipts.remove(id);
  }

  @RequirePermission('receipt:create')
  @HttpCode(200)
  @Post(':id/lines')
  addLine(@Param('id', new ZodPipe(uuid)) id: string, @Body(new ZodPipe(LineAdd)) b: z.infer<typeof LineAdd>) {
    return this.receipts.addLine(id, b.version, b.line);
  }

  @RequirePermission('receipt:create')
  @Patch(':id/lines/:line_id')
  updateLine(
    @Param('id', new ZodPipe(uuid)) id: string,
    @Param('line_id', new ZodPipe(uuid)) lineId: string,
    @Body(new ZodPipe(LineUpdate)) b: z.infer<typeof LineUpdate>,
  ) {
    return this.receipts.updateLine(id, lineId, b.version, b.line);
  }

  @RequirePermission('receipt:create')
  @Delete(':id/lines/:line_id')
  removeLine(
    @Param('id', new ZodPipe(uuid)) id: string,
    @Param('line_id', new ZodPipe(uuid)) lineId: string,
    @Query(new ZodPipe(z.object({ version: z.coerce.number().int().min(0).max(2_000_000_000) }).strict())) q: { version: number },
  ) {
    return this.receipts.removeLine(id, lineId, q.version);
  }

  /** Ảnh thùng hàng / chứng từ giao chụp trên máy tính bảng khi nhận (NC-43 — CP06 lát 8b): chỉ phiếu tạm */
  @RequirePermission('receipt:create')
  @HttpCode(200)
  @Post(':id/photos')
  addPhoto(@Param('id', new ZodPipe(uuid)) id: string, @Body(new ZodPipe(PhotoAdd)) b: z.infer<typeof PhotoAdd>) {
    return this.receipts.attachPhoto(id, b.version, b.file_id, b.line_id, b.role);
  }

  /** gỡ ảnh gắn nhầm (phiếu tạm; chỉ ảnh do mình chụp) */
  @RequirePermission('receipt:create')
  @Delete(':id/photos/:file_id')
  detachPhoto(
    @Param('id', new ZodPipe(uuid)) id: string,
    @Param('file_id', new ZodPipe(uuid)) fileId: string,
    @Query(new ZodPipe(z.object({ version: z.coerce.number().int().min(0).max(2_000_000_000) }).strict())) q: { version: number },
  ) {
    return this.receipts.detachPhoto(id, q.version, fileId);
  }

  @RequirePermission('receipt:read')
  @Get(':id/photos/:file_id/download-url')
  photoUrl(@Param('id', new ZodPipe(uuid)) id: string, @Param('file_id', new ZodPipe(uuid)) fileId: string) {
    return this.receipts.photoUrl(id, fileId, this.storage);
  }

  @RequirePermission('receipt:create')
  @HttpCode(200)
  @Post(':id/complete')
  complete(@Param('id', new ZodPipe(uuid)) id: string, @Body(new ZodPipe(Complete)) b: z.infer<typeof Complete>) {
    return this.receipts.complete(id, b.version, b.manual_allocations ?? []);
  }

  @RequirePermission('receipt:create')
  @MasterOnly()
  @HttpCode(200)
  @Post(':id/cancel')
  cancel(@Param('id', new ZodPipe(uuid)) id: string, @Body(new ZodPipe(Cancel)) b: z.infer<typeof Cancel>) {
    return this.receipts.cancel(id, b.version, b.reason);
  }

  /** Chi phí nhập (§5.4, §21.3.5): phiếu tạm ⇒ phân bổ khi hoàn thành; phiếu đã hoàn thành ⇒ chi phí đến muộn, phân bổ ngay */
  @RequirePermission('purchase_price:write')
  @HttpCode(200)
  @Post(':id/costs')
  addCost(@Param('id', new ZodPipe(uuid)) id: string, @Body(new ZodPipe(CostAdd)) b: z.infer<typeof CostAdd>) {
    return this.receipts.addCost(id, b);
  }

  /** Đảo khoản chi phí đã phân bổ (ghi sai — CP06 lát 6): chỉ Master; lô đã bán cần xác thực lại */
  @RequirePermission('purchase_price:write')
  @MasterOnly()
  @HttpCode(200)
  @Post(':id/costs/:entry_id/reverse')
  reverseCost(
    @Param('id', new ZodPipe(uuid)) id: string,
    @Param('entry_id', new ZodPipe(uuid)) entryId: string,
    @Body(new ZodPipe(CostReverse)) b: z.infer<typeof CostReverse>,
  ) {
    return this.receipts.reverseCost(id, entryId, b.reason);
  }

  @RequirePermission('purchase_price:write')
  @Delete(':id/costs/:entry_id')
  removeCost(
    @Param('id', new ZodPipe(uuid)) id: string,
    @Param('entry_id', new ZodPipe(uuid)) entryId: string,
    @Query(new ZodPipe(z.object({ version: z.coerce.number().int().min(0).max(2_000_000_000) }).strict()))
    q: { version: number },
  ) {
    return this.receipts.removeCost(id, entryId, q.version);
  }
}
