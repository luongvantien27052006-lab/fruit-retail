import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { MasterOnly, RequirePermission } from '../common/access';
import { ZodPipe } from '../common/zod.pipe';
import { optText, text, uuid } from '../org/org-fields';
import { StocktakesService } from './stocktakes.service';

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const version = int(0, 2_000_000_000);
const grams = int(0, 100_000_000);
const units = int(0, 10_000_000);
const Create = z
  .object({
    location_id: uuid,
    sku_ids: z.array(uuid).min(1).max(500).optional(),
    blind: z.boolean().optional(),
    note: optText(2000),
  })
  .strict();
const AddLine = z.object({ version, batch_id: uuid }).strict();
const Count = z
  .object({ version, counted_g: grams.optional(), counted_units: units.optional(), explanation: optText(1000) })
  .strict()
  .refine((b) => Object.keys(b).length > 1, 'cần số đếm hoặc giải trình');
const CountSku = z
  .object({
    version,
    sku_id: uuid,
    counted_g: grams.optional(),
    counted_units: units.optional(),
    explanation: optText(1000),
  })
  .strict()
  .refine((b) => b.counted_g !== undefined || b.counted_units !== undefined, 'cần số đếm');
const Spoil = z
  .object({
    version,
    qty_g: grams.optional(),
    qty_units: units.optional(),
    reason_code: z.string().regex(/^[A-Z][A-Z_]{1,31}$/, 'mã lý do không hợp lệ'),
    note: optText(500),
  })
  .strict();
const VersionOnly = z.object({ version }).strict();
const Reason = z.object({ version, reason: text(500).pipe(z.string().min(3, 'lý do tối thiểu 3 ký tự')) }).strict();
const List = z
  .object({
    status: z.enum(['DRAFT', 'PENDING_APPROVAL', 'COMPLETED', 'CANCELLED']).optional(),
    location_id: uuid.optional(),
    q: text(32).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    after: uuid.optional(),
  })
  .strict();
const GetQ = z.object({ group: z.enum(['ALL', 'MATCHED', 'VARIANCE', 'UNCOUNTED']).default('ALL') }).strict();
const VersionQuery = z.object({ version: z.coerce.number().int().min(0).max(2_000_000_000) }).strict();
const Id = new ZodPipe(uuid);

/**
 * /v1/admin/stocktakes — kiểm kê (CP06 lát 4, §5.7). Mã quyền ở route là cửa vào; phạm vi theo vị trí kiểm, đếm mù, người
 * duyệt ≠ người tạo và hạn mức duyệt kiểm trong dịch vụ. Hủy phiếu đã hoàn thành (đảo điều chỉnh) chỉ Master.
 */
@Controller('admin/stocktakes')
export class StocktakesController {
  constructor(private readonly st: StocktakesService) {}

  @RequirePermission('stocktake:create')
  @Get()
  list(@Query(new ZodPipe(List)) q: z.infer<typeof List>) {
    return this.st.list(q);
  }

  @RequirePermission('stocktake:create')
  @Post()
  create(@Body(new ZodPipe(Create)) b: z.infer<typeof Create>) {
    return this.st.create(b);
  }

  @RequirePermission('stocktake:create')
  @Get(':id')
  get(@Param('id', Id) id: string, @Query(new ZodPipe(GetQ)) q: z.infer<typeof GetQ>) {
    return this.st.get(id, q.group);
  }

  @RequirePermission('stocktake:create')
  @Delete(':id')
  remove(@Param('id', Id) id: string) {
    return this.st.remove(id);
  }

  @RequirePermission('stocktake:create')
  @HttpCode(200)
  @Post(':id/lines')
  addLine(@Param('id', Id) id: string, @Body(new ZodPipe(AddLine)) b: z.infer<typeof AddLine>) {
    return this.st.addLine(id, b.version, b.batch_id);
  }

  @RequirePermission('stocktake:create')
  @Patch(':id/lines/:line_id')
  count(
    @Param('id', Id) id: string,
    @Param('line_id', Id) lineId: string,
    @Body(new ZodPipe(Count)) b: z.infer<typeof Count>,
  ) {
    return this.st.count(id, lineId, b.version, b);
  }

  @RequirePermission('stocktake:create')
  @Delete(':id/lines/:line_id')
  removeLine(
    @Param('id', Id) id: string,
    @Param('line_id', Id) lineId: string,
    @Query(new ZodPipe(VersionQuery)) q: z.infer<typeof VersionQuery>,
  ) {
    return this.st.removeLine(id, lineId, q.version);
  }

  @RequirePermission('stocktake:create')
  @HttpCode(200)
  @Post(':id/count-sku')
  countSku(@Param('id', Id) id: string, @Body(new ZodPipe(CountSku)) b: z.infer<typeof CountSku>) {
    return this.st.countSku(id, b.version, b.sku_id, b);
  }

  @RequirePermission('stocktake:create')
  @HttpCode(200)
  @Post(':id/lines/:line_id/spoil')
  spoil(
    @Param('id', Id) id: string,
    @Param('line_id', Id) lineId: string,
    @Body(new ZodPipe(Spoil)) b: z.infer<typeof Spoil>,
  ) {
    return this.st.spoilNow(id, lineId, b.version, b);
  }

  @RequirePermission('stocktake:create')
  @HttpCode(200)
  @Post(':id/submit')
  submit(@Param('id', Id) id: string, @Body(new ZodPipe(VersionOnly)) b: z.infer<typeof VersionOnly>) {
    return this.st.submit(id, b.version);
  }

  @RequirePermission('stocktake:approve')
  @HttpCode(200)
  @Post(':id/approve')
  approve(@Param('id', Id) id: string, @Body(new ZodPipe(VersionOnly)) b: z.infer<typeof VersionOnly>) {
    return this.st.approve(id, b.version);
  }

  @RequirePermission('stocktake:approve')
  @HttpCode(200)
  @Post(':id/reject')
  reject(@Param('id', Id) id: string, @Body(new ZodPipe(Reason)) b: z.infer<typeof Reason>) {
    return this.st.reject(id, b.version, b.reason);
  }

  @RequirePermission('stocktake:approve')
  @MasterOnly()
  @HttpCode(200)
  @Post(':id/cancel')
  cancel(@Param('id', Id) id: string, @Body(new ZodPipe(Reason)) b: z.infer<typeof Reason>) {
    return this.st.cancel(id, b.version, b.reason);
  }
}
