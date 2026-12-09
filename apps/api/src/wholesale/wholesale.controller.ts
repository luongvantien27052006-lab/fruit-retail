import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../common/access';
import { ZodPipe } from '../common/zod.pipe';
import { flag, optText, text, uuid } from '../org/org-fields';
import { WholesaleCustomersService } from './customers.service';
import { PriceListsService } from './price-lists.service';

const Id = new ZodPipe(uuid);
const version = z.number().int().min(0).max(2_000_000_000);
/** SĐT: kiểm định dạng Việt Nam ở dịch vụ (chuẩn hóa E.164) */
const Phone = z
  .string()
  .trim()
  .min(9)
  .max(20)
  .regex(/^[+\d .()-]+$/, 'số điện thoại');
const TaxCode = z
  .string()
  .trim()
  .regex(/^[0-9]{10}(-[0-9]{3})?$/, 'mã số thuế: 10 chữ số, chi nhánh thêm -3 chữ số');
const day = z.iso.date();
const money = z.number().int().min(1).max(1_000_000_000);

const customerFields = {
  name: text(200),
  contact_name: optText(200),
  phone: Phone.nullable().optional(),
  address: optText(500),
  tax_code: TaxCode.nullable().optional(),
  price_list_id: uuid.nullable().optional(),
  credit_limit: z.number().int().min(0).max(100_000_000_000).nullable().optional(),
  payment_terms_days: z.number().int().min(0).max(365).optional(),
  note: optText(2000),
};
const CustomerCreate = z.object(customerFields).strict();
const CustomerUpdate = z
  .object({ ...customerFields, name: customerFields.name.optional(), archived: z.boolean().optional(), version })
  .strict()
  .refine((b) => Object.keys(b).length > 1, 'cần ít nhất một trường');
const CustomerList = z
  .object({
    q: text(100).optional(),
    include_archived: flag.default(false),
    with_debt: flag.default(false),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    after: z
      .string()
      .regex(/^KS[0-9]{1,6}$/)
      .optional(),
  })
  .strict();

const PriceItem = z
  .object({
    sku_id: uuid,
    price_per_kg: money.nullable().optional(),
    price_per_unit: money.nullable().optional(),
    min_qty_g: z.number().int().min(0).max(100_000_000).optional(),
    min_units: z.number().int().min(0).max(10_000_000).optional(),
  })
  .strict();
const Items = z.array(PriceItem).max(2000);
const PriceListCreate = z
  .object({
    name: text(200),
    note: optText(2000),
    valid_from: day,
    valid_to: day.nullable().optional(),
    items: Items.optional(),
  })
  .strict();
const PriceListUpdate = z
  .object({
    version,
    name: text(200).optional(),
    note: optText(2000),
    valid_from: day.optional(),
    valid_to: day.nullable().optional(),
    archived: z.boolean().optional(),
    items: Items.optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 1, 'cần ít nhất một trường');
const PriceListList = z.object({ include_archived: flag.default(false) }).strict();

/** /v1/admin/wholesale-customers — khách sỉ (CP16 lát 2, §9). Công nợ / đơn sỉ: lát 3–6. */
@Controller('admin/wholesale-customers')
export class WholesaleCustomersController {
  constructor(private readonly customers: WholesaleCustomersService) {}

  @RequirePermission('wholesale:read')
  @Get()
  list(@Query(new ZodPipe(CustomerList)) q: z.infer<typeof CustomerList>) {
    return this.customers.list(q);
  }

  @RequirePermission('wholesale:write')
  @Post()
  create(@Body(new ZodPipe(CustomerCreate)) b: z.infer<typeof CustomerCreate>) {
    return this.customers.create(b);
  }

  @RequirePermission('wholesale:read')
  @Get(':id')
  get(@Param('id', Id) id: string) {
    return this.customers.get(id);
  }

  @RequirePermission('wholesale:write')
  @Patch(':id')
  update(@Param('id', Id) id: string, @Body(new ZodPipe(CustomerUpdate)) b: z.infer<typeof CustomerUpdate>) {
    return this.customers.update(id, b);
  }
}

/** /v1/admin/wholesale-price-lists — bảng giá sỉ theo nhóm khách (CP16 lát 2, §9.6). */
@Controller('admin/wholesale-price-lists')
export class WholesalePriceListsController {
  constructor(private readonly lists: PriceListsService) {}

  @RequirePermission('wholesale:read')
  @Get()
  list(@Query(new ZodPipe(PriceListList)) q: z.infer<typeof PriceListList>) {
    return this.lists.list(q);
  }

  @RequirePermission('wholesale:write')
  @Post()
  create(@Body(new ZodPipe(PriceListCreate)) b: z.infer<typeof PriceListCreate>) {
    return this.lists.create(b);
  }

  @RequirePermission('wholesale:read')
  @Get(':id')
  get(@Param('id', Id) id: string) {
    return this.lists.get(id);
  }

  @RequirePermission('wholesale:write')
  @Patch(':id')
  update(@Param('id', Id) id: string, @Body(new ZodPipe(PriceListUpdate)) b: z.infer<typeof PriceListUpdate>) {
    return this.lists.update(id, b);
  }
}
