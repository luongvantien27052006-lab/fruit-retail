import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { MasterOnly, RequirePermission } from '../common/access';
import { ZodPipe } from '../common/zod.pipe';
import { optText, text, uuid } from '../org/org-fields';
import { ObjectStorage } from '../infra/object-storage.service';
import { SupplierReturnsService } from './supplier-returns.service';

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const version = int(0, 2_000_000_000);
const lineFields = {
  qty_g: int(0, 100_000_000).optional(),
  qty_units: int(0, 10_000_000).optional(),
  refund_landed_amount: int(0, 1_000_000_000_000).optional(),
};
const Line = z.object({ batch_id: uuid, ...lineFields }).strict();
const Create = z
  .object({
    supplier_id: uuid,
    location_id: uuid,
    receipt_id: uuid.nullable().optional(),
    reason: optText(500),
    lines: z.array(Line).max(200).optional(),
  })
  .strict();
const Update = z
  .object({ version, reason: optText(500) })
  .strict()
  .refine((b) => b.reason !== undefined, 'cần ghi lý do (để trống bằng null)');
const LineAdd = z.object({ version, line: Line }).strict();
const LineUpdate = z
  .object({ version, line: z.object(lineFields).strict() })
  .strict()
  .refine((b) => Object.keys(b.line).length > 0, 'cần ít nhất một trường cần sửa');
const VersionOnly = z.object({ version }).strict();
const Cancel = z.object({ version, reason: text(500).pipe(z.string().min(3, 'lý do tối thiểu 3 ký tự')) }).strict();
const List = z
  .object({
    status: z.enum(['DRAFT', 'COMPLETED', 'CANCELLED']).optional(),
    supplier_id: uuid.optional(),
    q: text(32).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    after: uuid.optional(),
  })
  .strict();
const VersionQuery = z.object({ version: z.coerce.number().int().min(0).max(2_000_000_000) }).strict();

/** /v1/admin/supplier-returns — trả hàng nhà cung cấp (CP05 lát 4, §21.3.2, §21.3.5). Hủy: chỉ Master (như phiếu nhận). */
@Controller('admin/supplier-returns')
export class SupplierReturnsController {
  constructor(
    private readonly returns: SupplierReturnsService,
    private readonly storage: ObjectStorage,
  ) {}

  /** tải ảnh gắn trên phiếu trả (ảnh hàng lỗi chuyển từ phiếu hủy — CP06 lát 7b) */
  @RequirePermission('receipt:read')
  @Get(':id/photos/:file_id/download-url')
  photoUrl(@Param('id', new ZodPipe(uuid)) id: string, @Param('file_id', new ZodPipe(uuid)) fileId: string) {
    return this.returns.photoUrl(id, fileId, this.storage);
  }

  @RequirePermission('receipt:read')
  @Get()
  list(@Query(new ZodPipe(List)) q: z.infer<typeof List>) {
    return this.returns.list(q);
  }

  @RequirePermission('receipt:create')
  @Post()
  create(@Body(new ZodPipe(Create)) b: z.infer<typeof Create>) {
    return this.returns.create(b);
  }

  @RequirePermission('receipt:read')
  @Get(':id')
  get(@Param('id', new ZodPipe(uuid)) id: string) {
    return this.returns.get(id);
  }

  @RequirePermission('receipt:create')
  @Patch(':id')
  update(@Param('id', new ZodPipe(uuid)) id: string, @Body(new ZodPipe(Update)) b: z.infer<typeof Update>) {
    return this.returns.update(id, b.version, b.reason);
  }

  @RequirePermission('receipt:create')
  @Delete(':id')
  remove(@Param('id', new ZodPipe(uuid)) id: string) {
    return this.returns.remove(id);
  }

  @RequirePermission('receipt:create')
  @HttpCode(200)
  @Post(':id/lines')
  addLine(@Param('id', new ZodPipe(uuid)) id: string, @Body(new ZodPipe(LineAdd)) b: z.infer<typeof LineAdd>) {
    return this.returns.addLine(id, b.version, b.line);
  }

  @RequirePermission('receipt:create')
  @Patch(':id/lines/:line_id')
  updateLine(
    @Param('id', new ZodPipe(uuid)) id: string,
    @Param('line_id', new ZodPipe(uuid)) lineId: string,
    @Body(new ZodPipe(LineUpdate)) b: z.infer<typeof LineUpdate>,
  ) {
    return this.returns.updateLine(id, lineId, b.version, b.line);
  }

  @RequirePermission('receipt:create')
  @Delete(':id/lines/:line_id')
  removeLine(
    @Param('id', new ZodPipe(uuid)) id: string,
    @Param('line_id', new ZodPipe(uuid)) lineId: string,
    @Query(new ZodPipe(VersionQuery)) q: z.infer<typeof VersionQuery>,
  ) {
    return this.returns.removeLine(id, lineId, q.version);
  }

  @RequirePermission('receipt:create')
  @HttpCode(200)
  @Post(':id/complete')
  complete(@Param('id', new ZodPipe(uuid)) id: string, @Body(new ZodPipe(VersionOnly)) b: z.infer<typeof VersionOnly>) {
    return this.returns.complete(id, b.version);
  }

  @RequirePermission('receipt:create')
  @MasterOnly()
  @HttpCode(200)
  @Post(':id/cancel')
  cancel(@Param('id', new ZodPipe(uuid)) id: string, @Body(new ZodPipe(Cancel)) b: z.infer<typeof Cancel>) {
    return this.returns.cancel(id, b.version, b.reason);
  }
}
