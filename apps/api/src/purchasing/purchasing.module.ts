import { Module } from '@nestjs/common';
import { AuditOutboxService } from '../common/audit-outbox.service';
import { ScopeService } from '../common/scope.service';
import { BatchesController } from './batches.controller';
import { BatchesService } from './batches.service';
import { ReceiptsController } from './receipts.controller';
import { ReceiptsService } from './receipts.service';

/** Mua hàng: phiếu nhận, lô, chi phí nhập, trả nhà cung cấp (CP05). */
@Module({
  controllers: [ReceiptsController, BatchesController],
  providers: [ReceiptsService, BatchesService, AuditOutboxService, ScopeService],
})
export class PurchasingModule {}
