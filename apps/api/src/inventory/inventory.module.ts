import { Module } from '@nestjs/common';
import { AuditOutboxService } from '../common/audit-outbox.service';
import { ScopeService } from '../common/scope.service';
import { TransfersController } from './transfers.controller';
import { TransfersService } from './transfers.service';

/** Sổ kho: điều chuyển, kiểm kê, hủy hàng, dùng nội bộ (CP06). Lõi trừ kho dùng chung ở `stock-ledger.ts`. */
@Module({
  controllers: [TransfersController],
  providers: [TransfersService, AuditOutboxService, ScopeService],
})
export class InventoryModule {}
