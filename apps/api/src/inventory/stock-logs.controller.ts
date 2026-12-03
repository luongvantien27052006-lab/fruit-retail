import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, type Type } from '@nestjs/common';
import { z } from 'zod';
import { MasterOnly, RequirePermission } from '../common/access';
import { ZodPipe } from '../common/zod.pipe';
import { optText, text, uuid } from '../org/org-fields';
import { ObjectStorage } from '../infra/object-storage.service';
import { InternalUsesService } from './internal-uses.service';
import { SpoilagesService } from './spoilages.service';
import type { StockLogsBase } from './stock-logs.base';

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const version = int(0, 2_000_000_000);
const qty = { qty_g: int(1, 100_000_000).optional(), qty_units: int(1, 10_000_000).optional() };
const Line = z
  .object({ batch_id: uuid, ...qty })
  .strict()
  .refine((b) => b.qty_g !== undefined || b.qty_units !== undefined, 'cần lượng');
const code = z.string().regex(/^[A-Z][A-Z_]{1,31}$/, 'mã không hợp lệ');
const LineAdd = z
  .object({ version, batch_id: uuid, ...qty })
  .strict()
  .refine((b) => b.qty_g !== undefined || b.qty_units !== undefined, 'cần lượng');
const LineUpdate = z
  .object({ version, ...qty })
  .strict()
  .refine((b) => b.qty_g !== undefined || b.qty_units !== undefined, 'cần lượng');
const Photo = z.object({ version, file_id: uuid, line_id: uuid.optional() }).strict();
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
const VersionQuery = z.object({ version: z.coerce.number().int().min(0).max(2_000_000_000) }).strict();
const Id = new ZodPipe(uuid);

const SpoilCreate = z
  .object({ location_id: uuid, reason_code: code, note: optText(2000), lines: z.array(Line).min(1).max(200) })
  .strict();
const SpoilUpdate = z
  .object({ version, reason_code: code.optional(), note: optText(2000) })
  .strict()
  .refine((b) => Object.keys(b).length > 1, 'không có gì để sửa');
const UseCreate = z
  .object({
    location_id: uuid,
    purpose: code,
    recipient: optText(200),
    note: optText(2000),
    lines: z.array(Line).min(1).max(200),
  })
  .strict();
const UseUpdate = z
  .object({ version, purpose: code.optional(), recipient: optText(200), note: optText(2000) })
  .strict()
  .refine((b) => Object.keys(b).length > 1, 'không có gì để sửa');

/** các thao tác chung của phiếu hủy / phiếu dùng nội bộ — `create` / `update` ở lớp con (thân yêu cầu khác nhau) */
function logController<S extends StockLogsBase>(svc: Type<S>, create: string, approve: string) {
  class LogController {
    constructor(
      readonly s: S,
      readonly storage: ObjectStorage,
    ) {}

    @RequirePermission(create)
    @Get()
    list(@Query(new ZodPipe(List)) q: z.infer<typeof List>) {
      return this.s.list(q);
    }

    @RequirePermission(create)
    @Get(':id')
    get(@Param('id', Id) id: string) {
      return this.s.get(id);
    }

    @RequirePermission(create)
    @Delete(':id')
    remove(@Param('id', Id) id: string) {
      return this.s.remove(id);
    }

    @RequirePermission(create)
    @HttpCode(200)
    @Post(':id/lines')
    addLine(@Param('id', Id) id: string, @Body(new ZodPipe(LineAdd)) b: z.infer<typeof LineAdd>) {
      return this.s.addLine(id, b.version, b);
    }

    @RequirePermission(create)
    @Patch(':id/lines/:line_id')
    updateLine(
      @Param('id', Id) id: string,
      @Param('line_id', Id) lineId: string,
      @Body(new ZodPipe(LineUpdate)) b: z.infer<typeof LineUpdate>,
    ) {
      return this.s.updateLine(id, lineId, b.version, b);
    }

    @RequirePermission(create)
    @Delete(':id/lines/:line_id')
    removeLine(
      @Param('id', Id) id: string,
      @Param('line_id', Id) lineId: string,
      @Query(new ZodPipe(VersionQuery)) q: z.infer<typeof VersionQuery>,
    ) {
      return this.s.removeLine(id, lineId, q.version);
    }

    @RequirePermission(create)
    @HttpCode(200)
    @Post(':id/photos')
    attachPhoto(@Param('id', Id) id: string, @Body(new ZodPipe(Photo)) b: z.infer<typeof Photo>) {
      return this.s.attachPhoto(id, b.version, b.file_id, b.line_id);
    }

    /** tải ảnh gắn trên phiếu — quyền đọc phiếu (người lập / người duyệt ở vị trí, Master) */
    @RequirePermission(create)
    @Get(':id/photos/:file_id/download-url')
    photoUrl(@Param('id', Id) id: string, @Param('file_id', Id) fileId: string) {
      return this.s.photoUrl(id, fileId, this.storage);
    }

    @RequirePermission(create)
    @Delete(':id/photos/:file_id')
    detachPhoto(
      @Param('id', Id) id: string,
      @Param('file_id', Id) fileId: string,
      @Query(new ZodPipe(VersionQuery)) q: z.infer<typeof VersionQuery>,
    ) {
      return this.s.detachPhoto(id, q.version, fileId);
    }

    @RequirePermission(create)
    @HttpCode(200)
    @Post(':id/submit')
    submit(@Param('id', Id) id: string, @Body(new ZodPipe(VersionOnly)) b: z.infer<typeof VersionOnly>) {
      return this.s.submit(id, b.version);
    }

    @RequirePermission(approve)
    @HttpCode(200)
    @Post(':id/approve')
    approve(@Param('id', Id) id: string, @Body(new ZodPipe(VersionOnly)) b: z.infer<typeof VersionOnly>) {
      return this.s.approve(id, b.version);
    }

    @RequirePermission(approve)
    @HttpCode(200)
    @Post(':id/reject')
    reject(@Param('id', Id) id: string, @Body(new ZodPipe(Reason)) b: z.infer<typeof Reason>) {
      return this.s.reject(id, b.version, b.reason);
    }

    @RequirePermission(approve)
    @MasterOnly()
    @HttpCode(200)
    @Post(':id/cancel')
    cancel(@Param('id', Id) id: string, @Body(new ZodPipe(Reason)) b: z.infer<typeof Reason>) {
      return this.s.cancel(id, b.version, b.reason);
    }
  }
  // tham số hàm dựng cho Nest (lớp sinh trong hàm không có metadata kiểu của TypeScript)
  Reflect.defineMetadata('design:paramtypes', [svc, ObjectStorage], LogController);
  return LogController;
}

/** /v1/admin/spoilages — phiếu hủy hàng (CP06 lát 5, §5.9, T22) */
@Controller('admin/spoilages')
export class SpoilagesController extends logController(SpoilagesService, 'spoilage:create', 'spoilage:approve') {
  @RequirePermission('spoilage:create')
  @Post()
  create(@Body(new ZodPipe(SpoilCreate)) b: z.infer<typeof SpoilCreate>) {
    return this.s.create({ location_id: b.location_id, reason: b.reason_code, note: b.note, lines: b.lines });
  }

  /** phiếu hủy tạm "lỗi từ nhà cung cấp" ⇒ phiếu trả nhà cung cấp tạm (lát 7b); cần thêm quyền lập phiếu trả ở vị trí */
  @RequirePermission('spoilage:create')
  @HttpCode(200)
  @Post(':id/to-supplier-return')
  toSupplierReturn(@Param('id', Id) id: string, @Body(new ZodPipe(VersionOnly)) b: z.infer<typeof VersionOnly>) {
    return this.s.toSupplierReturn(id, b.version);
  }

  @RequirePermission('spoilage:create')
  @Patch(':id')
  update(@Param('id', Id) id: string, @Body(new ZodPipe(SpoilUpdate)) b: z.infer<typeof SpoilUpdate>) {
    return this.s.update(id, b.version, { reason: b.reason_code, note: b.note });
  }
}

/** /v1/admin/internal-uses — phiếu xuất dùng nội bộ (CP06 lát 5, §21.3.4) */
@Controller('admin/internal-uses')
export class InternalUsesController extends logController(
  InternalUsesService,
  'internal_use:create',
  'internal_use:approve',
) {
  @RequirePermission('internal_use:create')
  @Post()
  create(@Body(new ZodPipe(UseCreate)) b: z.infer<typeof UseCreate>) {
    return this.s.create({
      location_id: b.location_id,
      reason: b.purpose,
      note: b.note,
      recipient: b.recipient,
      lines: b.lines,
    });
  }

  @RequirePermission('internal_use:create')
  @Patch(':id')
  update(@Param('id', Id) id: string, @Body(new ZodPipe(UseUpdate)) b: z.infer<typeof UseUpdate>) {
    return this.s.update(id, b.version, { reason: b.purpose, note: b.note, recipient: b.recipient });
  }
}
