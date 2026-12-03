import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../common/access';
import { ZodPipe } from '../common/zod.pipe';
import { flag, text, uuid } from '../org/org-fields';
import { StockService } from './stock.service';

const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const List = z
  .object({
    location_id: uuid.optional(),
    sku_id: uuid.optional(),
    q: text(64).optional(),
    include_zero: flag.default(false),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    after: z
      .string()
      .regex(new RegExp(`^${UUID_RE}[.]${UUID_RE}$`, 'i'), 'con trỏ trang không hợp lệ')
      .optional(),
  })
  .strict();

/** /v1/admin/stock — tồn kho theo vị trí và lô (CP06 lát 7). Phạm vi theo `stock:read` trong dịch vụ. */
@Controller('admin/stock')
export class StockController {
  constructor(private readonly stock: StockService) {}

  @RequirePermission('stock:read')
  @Get()
  list(@Query(new ZodPipe(List)) q: z.infer<typeof List>) {
    return this.stock.list(q);
  }
}
