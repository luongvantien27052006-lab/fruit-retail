import { Module } from '@nestjs/common';
import { AuditOutboxService } from '../common/audit-outbox.service';
import { WholesaleCustomersService } from './customers.service';
import { PriceListsService } from './price-lists.service';
import { ScopeService } from '../common/scope.service';
import { WholesaleFulfillmentService } from './fulfillment.service';
import { WholesaleOrdersService } from './orders.service';
import {
  WholesaleCustomersController,
  WholesaleFulfillmentController,
  WholesaleOrdersController,
  WholesalePickingController,
  WholesalePriceListsController,
} from './wholesale.controller';

/** Bán sỉ (CP16): khách sỉ, bảng giá sỉ (lát 2); đơn sỉ, soạn, giao, công nợ (lát 3–6). */
@Module({
  controllers: [
    WholesaleCustomersController,
    WholesalePriceListsController,
    WholesaleOrdersController,
    WholesalePickingController,
    WholesaleFulfillmentController,
  ],
  providers: [
    WholesaleCustomersService,
    PriceListsService,
    WholesaleOrdersService,
    WholesaleFulfillmentService,
    AuditOutboxService,
    ScopeService,
  ],
  exports: [WholesaleCustomersService, PriceListsService],
})
export class WholesaleModule {}
