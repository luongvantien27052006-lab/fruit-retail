import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../common/access';
import { ZodPipe } from '../common/zod.pipe';
import { flag, optText, text, uuid } from '../org/org-fields';
import { ObjectStorage } from '../infra/object-storage.service';
import { TransfersService } from './transfers.service';

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const version = int(0, 2_000_000_000);
const grams = int(0, 100_000_000);
const units = int(0, 10_000_000);
const isoTime = z.iso.datetime({ offset: true });
const Line = z
  .object({ sku_id: uuid, batch_id: uuid.optional(), requested_g: grams.optional(), requested_units: units.optional() })
  .strict();
const Create = z
  .object({
    from_location_id: uuid,
    to_location_id: uuid,
    note: optText(2000),
    expected_at: isoTime.nullable().optional(),
    lines: z.array(Line).max(500).optional(),
  })
  .strict();
const Update = z
  .object({
    version,
    from_location_id: uuid.optional(),
    to_location_id: uuid.optional(),
    note: optText(2000),
    expected_at: isoTime.nullable().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 1, 'cần ít nhất một trường cần sửa');
const LineAdd = z.object({ version, line: Line }).strict();
const LineUpdate = z
  .object({
    version,
    line: z
      .object({
        requested_g: grams.optional(),
        requested_units: units.optional(),
        shipped_g: grams.optional(),
        shipped_units: units.optional(),
      })
      .strict(),
  })
  .strict()
  .refine((b) => Object.keys(b.line).length > 0, 'cần ít nhất một trường cần sửa');
const VersionOnly = z.object({ version }).strict();
const Photo = z.object({ version, file_id: uuid, line_id: uuid.optional() }).strict();
const Receive = z
  .object({
    version,
    lines: z
      .array(
        z
          .object({
            line_id: uuid,
            received_g: grams.optional(),
            received_units: units.optional(),
            variance_reason: optText(500),
          })
          .strict(),
      )
      .max(500),
  })
  .strict();
const Cancel = z.object({ version, reason: text(500).pipe(z.string().min(3, 'lý do tối thiểu 3 ký tự')) }).strict();
const List = z
  .object({
    status: z.enum(['DRAFT', 'PICKING', 'IN_TRANSIT', 'RECEIVED', 'CLOSED', 'CANCELLED']).optional(),
    location_id: uuid.optional(),
    overdue: flag.optional(),
    q: text(32).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    after: uuid.optional(),
  })
  .strict();
const VersionQuery = z.object({ version: z.coerce.number().int().min(0).max(2_000_000_000) }).strict();
const Id = new ZodPipe(uuid);

/**
 * /v1/admin/transfers — điều chuyển (CP06 lát 3, §5.10). Mã quyền ở route là cửa vào; phạm vi theo nơi xuất / nơi nhận và
 * quyền theo bước (soạn / xuất ở nơi xuất, nhận ở nơi nhận, hủy sau khi nhận chỉ Master) kiểm trong dịch vụ.
 */
@Controller('admin/transfers')
export class TransfersController {
  constructor(
    private readonly transfers: TransfersService,
    private readonly storage: ObjectStorage,
  ) {}

  @RequirePermission('transfer:create')
  @Get()
  list(@Query(new ZodPipe(List)) q: z.infer<typeof List>) {
    return this.transfers.list(q);
  }

  @RequirePermission('transfer:create')
  @Post()
  create(@Body(new ZodPipe(Create)) b: z.infer<typeof Create>) {
    return this.transfers.create(b);
  }

  @RequirePermission('transfer:create')
  @Get(':id')
  get(@Param('id', Id) id: string) {
    return this.transfers.get(id);
  }

  @RequirePermission('transfer:create')
  @Patch(':id')
  update(@Param('id', Id) id: string, @Body(new ZodPipe(Update)) b: z.infer<typeof Update>) {
    return this.transfers.update(id, b);
  }

  @RequirePermission('transfer:create')
  @Delete(':id')
  remove(@Param('id', Id) id: string) {
    return this.transfers.remove(id);
  }

  @RequirePermission('transfer:create')
  @HttpCode(200)
  @Post(':id/lines')
  addLine(@Param('id', Id) id: string, @Body(new ZodPipe(LineAdd)) b: z.infer<typeof LineAdd>) {
    return this.transfers.addLine(id, b.version, b.line);
  }

  @RequirePermission('transfer:create')
  @Patch(':id/lines/:line_id')
  updateLine(
    @Param('id', Id) id: string,
    @Param('line_id', Id) lineId: string,
    @Body(new ZodPipe(LineUpdate)) b: z.infer<typeof LineUpdate>,
  ) {
    return this.transfers.updateLine(id, lineId, b.version, b.line);
  }

  @RequirePermission('transfer:create')
  @Delete(':id/lines/:line_id')
  removeLine(
    @Param('id', Id) id: string,
    @Param('line_id', Id) lineId: string,
    @Query(new ZodPipe(VersionQuery)) q: z.infer<typeof VersionQuery>,
  ) {
    return this.transfers.removeLine(id, lineId, q.version);
  }

  @RequirePermission('transfer:ship')
  @HttpCode(200)
  @Post(':id/start-picking')
  startPicking(@Param('id', Id) id: string, @Body(new ZodPipe(VersionOnly)) b: z.infer<typeof VersionOnly>) {
    return this.transfers.startPicking(id, b.version);
  }

  @RequirePermission('transfer:ship')
  @HttpCode(200)
  @Post(':id/ship')
  ship(@Param('id', Id) id: string, @Body(new ZodPipe(VersionOnly)) b: z.infer<typeof VersionOnly>) {
    return this.transfers.ship(id, b.version);
  }

  @RequirePermission('transfer:receive')
  @HttpCode(200)
  @Post(':id/receive')
  receive(@Param('id', Id) id: string, @Body(new ZodPipe(Receive)) b: z.infer<typeof Receive>) {
    return this.transfers.receive(id, b.version, b.lines);
  }

  @RequirePermission('transfer:receive')
  @HttpCode(200)
  @Post(':id/photos')
  attachPhoto(@Param('id', Id) id: string, @Body(new ZodPipe(Photo)) b: z.infer<typeof Photo>) {
    return this.transfers.attachPhoto(id, b.version, b.file_id, b.line_id);
  }

  /** tải ảnh lệch gắn trên phiếu — quyền đọc phiếu (như GET chi tiết) */
  @RequirePermission('transfer:create')
  @Get(':id/photos/:file_id/download-url')
  photoUrl(@Param('id', Id) id: string, @Param('file_id', Id) fileId: string) {
    return this.transfers.photoUrl(id, fileId, this.storage);
  }

  @RequirePermission('transfer:receive')
  @Delete(':id/photos/:file_id')
  detachPhoto(
    @Param('id', Id) id: string,
    @Param('file_id', Id) fileId: string,
    @Query(new ZodPipe(VersionQuery)) q: z.infer<typeof VersionQuery>,
  ) {
    return this.transfers.detachPhoto(id, q.version, fileId);
  }

  @RequirePermission('transfer:receive')
  @HttpCode(200)
  @Post(':id/close')
  close(@Param('id', Id) id: string, @Body(new ZodPipe(VersionOnly)) b: z.infer<typeof VersionOnly>) {
    return this.transfers.close(id, b.version);
  }

  @RequirePermission('transfer:ship')
  @HttpCode(200)
  @Post(':id/cancel')
  cancel(@Param('id', Id) id: string, @Body(new ZodPipe(Cancel)) b: z.infer<typeof Cancel>) {
    return this.transfers.cancel(id, b.version, b.reason);
  }
}
