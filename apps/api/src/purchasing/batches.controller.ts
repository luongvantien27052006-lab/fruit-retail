import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../common/access';
import { ZodPipe } from '../common/zod.pipe';
import { optText, text, uuid } from '../org/org-fields';
import { BATCH_STATUSES, BatchesService } from './batches.service';

const BatchList = z
  .object({
    status: z.enum(BATCH_STATUSES).optional(),
    sku_id: uuid.optional(),
    receipt_id: uuid.optional(),
    q: text(32).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    after: uuid.optional(),
  })
  .strict();
const BatchCost = z
  .object({
    version: z.number().int().min(0).max(2_000_000_000),
    invoice_amount: z.number().int().min(0).max(1_000_000_000_000).optional(),
    price_per_kg: z.number().int().min(1).max(1_000_000_000).optional(),
    reason: optText(500),
  })
  .strict()
  .refine(
    (b) => (b.invoice_amount == null) !== (b.price_per_kg == null),
    'ghi đúng một trong hai: tổng tiền hàng hoặc giá theo kg',
  );

/** /v1/admin/batches — lô hàng (CP05 lát 3): danh sách, nhập / sửa giá nhập. */
@Controller('admin')
export class BatchesController {
  constructor(private readonly batches: BatchesService) {}

  @RequirePermission('batch:read')
  @Get('batches')
  list(@Query(new ZodPipe(BatchList)) q: z.infer<typeof BatchList>) {
    return this.batches.list(q);
  }

  /** Nhập giá cho lô chờ giá / sửa giá nhập. Lô đã có bán: Master + xác thực lại kiểm trong dịch vụ (§5.4). */
  @RequirePermission('batch:cost_write')
  @HttpCode(200)
  @Post('batches/:id/cost')
  setCost(@Param('id', new ZodPipe(uuid)) id: string, @Body(new ZodPipe(BatchCost)) b: z.infer<typeof BatchCost>) {
    return this.batches.setCost(id, b);
  }

  /** người ghi chi phí cần danh mục loại chi phí (review bảo mật lát 3) */
  @RequirePermission('purchase_price:write')
  @Get('landed-cost-types')
  landedCostTypes() {
    return this.batches.landedCostTypes();
  }
}
