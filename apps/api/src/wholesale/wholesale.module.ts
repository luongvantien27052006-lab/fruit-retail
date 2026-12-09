import { Module } from '@nestjs/common';
import { AuditOutboxService } from '../common/audit-outbox.service';
import { WholesaleCustomersService } from './customers.service';
import { PriceListsService } from './price-lists.service';
import { WholesaleOrdersService } from './orders.service';
import {
  WholesaleCustomersController,
  WholesaleOrdersController,
  WholesalePriceListsController,
} from './wholesale.controller';

/** Bán sỉ (CP16): khách sỉ, bảng giá sỉ (lát 2); đơn sỉ, soạn, giao, công nợ (lát 3–6). */
@Module({
  controllers: [WholesaleCustomersController, WholesalePriceListsController, WholesaleOrdersController],
  providers: [WholesaleCustomersService, PriceListsService, WholesaleOrdersService, AuditOutboxService],
  exports: [WholesaleCustomersService, PriceListsService],
})
export class WholesaleModule {}
