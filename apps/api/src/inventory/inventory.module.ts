import { Module } from '@nestjs/common';
import { ApprovalLimitsService } from '../common/approval-limits.service';
import { AuditOutboxService } from '../common/audit-outbox.service';
import { ScopeService } from '../common/scope.service';
import { PurchasingModule } from '../purchasing/purchasing.module';
import { InternalUsesService } from './internal-uses.service';
import { SpoilagesService } from './spoilages.service';
import { InternalUsesController, SpoilagesController } from './stock-logs.controller';
import { StocktakesController } from './stocktakes.controller';
import { StocktakesService } from './stocktakes.service';
import { StockController } from './stock.controller';
import { StockService } from './stock.service';
import { TransfersController } from './transfers.controller';
import { TransfersService } from './transfers.service';

/** Sổ kho: điều chuyển, kiểm kê, hủy hàng, dùng nội bộ (CP06). Lõi trừ kho dùng chung ở `stock-ledger.ts`. */
@Module({
  imports: [PurchasingModule],
  controllers: [
    StockController,
    TransfersController,
    StocktakesController,
    SpoilagesController,
    InternalUsesController,
  ],
  providers: [
    StockService,
    TransfersService,
    StocktakesService,
    SpoilagesService,
    InternalUsesService,
    AuditOutboxService,
    ScopeService,
    ApprovalLimitsService,
  ],
})
export class InventoryModule {}
