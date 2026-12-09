import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../common/access';
import { ZodPipe } from '../common/zod.pipe';
import { flag, optText, text, uuid } from '../org/org-fields';
import { WholesaleCustomersService } from './customers.service';
import { WholesaleFulfillmentService } from './fulfillment.service';
import { WholesaleOrdersService } from './orders.service';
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

const OrderLine = z
  .object({
    sku_id: uuid,
    ordered_g: z.number().int().min(0).max(100_000_000).optional(),
    ordered_units: z.number().int().min(0).max(10_000_000).optional(),
    sku_unit_id: uuid.nullable().optional(),
    unit_qty: z.number().int().min(1).max(100_000).nullable().optional(),
    price_per_kg: money.nullable().optional(),
    price_per_unit: money.nullable().optional(),
    spec_note: optText(500),
  })
  .strict();
const orderHeader = {
  delivery_date: day.nullable().optional(),
  delivery_window: optText(100),
  delivery_address: optText(500),
  recipient_name: optText(200),
  recipient_phone: Phone.nullable().optional(),
  delivery_method: z.enum(['SELF_PICKUP', 'INTERNAL_SHIPPER', 'OTHER']).nullable().optional(),
  delivery_party: optText(200),
  discount_bps: z.number().int().min(1).max(10_000).nullable().optional(),
  discount_amount: z.number().int().min(1).max(100_000_000_000).nullable().optional(),
  shipping_fee: z.number().int().min(0).max(1_000_000_000).optional(),
  packing_fee: z.number().int().min(0).max(1_000_000_000).optional(),
  note: optText(2000),
};
const OrderCreate = z
  .object({ customer_id: uuid, location_id: uuid, ...orderHeader, lines: z.array(OrderLine).min(1).max(500) })
  .strict();
const OrderUpdate = z
  .object({
    version,
    location_id: uuid.optional(),
    ...orderHeader,
    lines: z.array(OrderLine).min(1).max(500).optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 1, 'cần ít nhất một trường');
const OrderList = z
  .object({
    status: z
      .enum([
        'DRAFT',
        'CONFIRMED',
        'PICKING',
        'READY',
        'DELIVERING',
        'DELIVERED',
        'PARTIALLY_PAID',
        'PAID',
        'CANCELLED',
      ])
      .optional(),
    customer_id: uuid.optional(),
    q: text(30).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    after: uuid.optional(),
  })
  .strict();
const Confirm = z
  .object({
    version,
    credit_override_reason: text(500).pipe(z.string().min(3, 'lý do tối thiểu 3 ký tự')).optional(),
  })
  .strict();
const Cancel = z.object({ version, reason: text(500).pipe(z.string().min(3, 'lý do tối thiểu 3 ký tự')) }).strict();

/** /v1/admin/wholesale-orders — đơn sỉ (CP16 lát 3, §9.1–§9.3): lên đơn, xác nhận (hạn mức T15), hủy. */
@Controller('admin/wholesale-orders')
export class WholesaleOrdersController {
  constructor(private readonly orders: WholesaleOrdersService) {}

  @RequirePermission('wholesale:read')
  @Get()
  list(@Query(new ZodPipe(OrderList)) q: z.infer<typeof OrderList>) {
    return this.orders.list(q);
  }

  @RequirePermission('wholesale:write')
  @Post()
  create(@Body(new ZodPipe(OrderCreate)) b: z.infer<typeof OrderCreate>) {
    return this.orders.create(b);
  }

  @RequirePermission('wholesale:read')
  @Get(':id')
  get(@Param('id', Id) id: string) {
    return this.orders.get(id);
  }

  @RequirePermission('wholesale:write')
  @Patch(':id')
  update(@Param('id', Id) id: string, @Body(new ZodPipe(OrderUpdate)) b: z.infer<typeof OrderUpdate>) {
    return this.orders.update(id, b);
  }

  @RequirePermission('wholesale:write')
  @Delete(':id')
  remove(@Param('id', Id) id: string) {
    return this.orders.remove(id);
  }

  @RequirePermission('wholesale:write')
  @HttpCode(200)
  @Post(':id/confirm')
  confirm(@Param('id', Id) id: string, @Body(new ZodPipe(Confirm)) b: z.infer<typeof Confirm>) {
    return this.orders.confirm(id, b);
  }

  @RequirePermission('wholesale:write')
  @HttpCode(200)
  @Post(':id/cancel')
  cancel(@Param('id', Id) id: string, @Body(new ZodPipe(Cancel)) b: z.infer<typeof Cancel>) {
    return this.orders.cancel(id, b);
  }
}

const VersionOnly = z.object({ version }).strict();
const Pick = z
  .object({
    batch_id: uuid,
    qty_g: z.number().int().min(0).max(100_000_000).optional(),
    qty_units: z.number().int().min(0).max(10_000_000).optional(),
  })
  .strict();
const Picks = z.object({ version, picks: z.array(Pick).max(50) }).strict();
const Dispatch = z
  .object({ version, delivery_method: z.enum(['INTERNAL_SHIPPER', 'OTHER']), delivery_party: optText(200) })
  .strict();
const Deliver = z.object({ version, self_pickup: z.boolean().optional() }).strict();
const Failed = z.object({ version, reason: text(500).pipe(z.string().min(3, 'lý do tối thiểu 3 ký tự')) }).strict();
const Queue = z
  .object({
    location_id: uuid.optional(),
    status: z.enum(['CONFIRMED', 'PICKING', 'READY', 'DELIVERING']).optional(),
  })
  .strict();

/** /v1/admin/wholesale-picking — hàng đợi soạn / giao đơn sỉ trong phạm vi (CP16 lát 4). */
@Controller('admin/wholesale-picking')
export class WholesalePickingController {
  constructor(private readonly f: WholesaleFulfillmentService) {}

  @RequirePermission('wholesale:fulfill')
  @Get()
  queue(@Query(new ZodPipe(Queue)) q: z.infer<typeof Queue>) {
    return this.f.queue(q);
  }
}

/** /v1/admin/wholesale-orders/{id}/… — soạn, cân, soạn xong, xuất, giao (CP16 lát 4, §9.3–§9.4). */
@Controller('admin/wholesale-orders/:id')
export class WholesaleFulfillmentController {
  constructor(private readonly f: WholesaleFulfillmentService) {}

  @RequirePermission('wholesale:fulfill')
  @Get('pick-sheet')
  sheet(@Param('id', Id) id: string) {
    return this.f.pickSheet(id);
  }

  @RequirePermission('wholesale:fulfill')
  @HttpCode(200)
  @Post('start-picking')
  start(@Param('id', Id) id: string, @Body(new ZodPipe(VersionOnly)) b: z.infer<typeof VersionOnly>) {
    return this.f.startPicking(id, b.version);
  }

  @RequirePermission('wholesale:fulfill')
  @Put('lines/:line_id/picks')
  picks(
    @Param('id', Id) id: string,
    @Param('line_id', Id) lineId: string,
    @Body(new ZodPipe(Picks)) b: z.infer<typeof Picks>,
  ) {
    return this.f.setPicks(id, lineId, b.version, b.picks);
  }

  @RequirePermission('wholesale:fulfill')
  @HttpCode(200)
  @Post('ready')
  ready(@Param('id', Id) id: string, @Body(new ZodPipe(VersionOnly)) b: z.infer<typeof VersionOnly>) {
    return this.f.ready(id, b.version);
  }

  @RequirePermission('wholesale:fulfill')
  @HttpCode(200)
  @Post('repick')
  repick(@Param('id', Id) id: string, @Body(new ZodPipe(Failed)) b: z.infer<typeof Failed>) {
    return this.f.repick(id, b);
  }

  @RequirePermission('wholesale:fulfill')
  @HttpCode(200)
  @Post('dispatch')
  dispatch(@Param('id', Id) id: string, @Body(new ZodPipe(Dispatch)) b: z.infer<typeof Dispatch>) {
    return this.f.dispatch(id, b);
  }

  @RequirePermission('wholesale:fulfill')
  @HttpCode(200)
  @Post('deliver')
  deliver(@Param('id', Id) id: string, @Body(new ZodPipe(Deliver)) b: z.infer<typeof Deliver>) {
    return this.f.deliver(id, b);
  }

  @RequirePermission('wholesale:fulfill')
  @HttpCode(200)
  @Post('delivery-failed')
  failed(@Param('id', Id) id: string, @Body(new ZodPipe(Failed)) b: z.infer<typeof Failed>) {
    return this.f.deliveryFailed(id, b);
  }
}
