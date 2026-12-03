import { Module } from '@nestjs/common';
import { AuditOutboxService } from '../common/audit-outbox.service';
import { ScopeService } from '../common/scope.service';
import { BatchesController } from './batches.controller';
import { BatchesService } from './batches.service';
import { ReceiptsController } from './receipts.controller';
import { SupplierReturnsController } from './supplier-returns.controller';
import { SupplierReturnsService } from './supplier-returns.service';
import { ReceiptsService } from './receipts.service';

/** Mua hàng: phiếu nhận, lô, chi phí nhập, trả nhà cung cấp (CP05). */
@Module({
  controllers: [ReceiptsController, BatchesController, SupplierReturnsController],
  providers: [ReceiptsService, BatchesService, SupplierReturnsService, AuditOutboxService, ScopeService],
  // phiếu hủy "lỗi từ nhà cung cấp" ⇒ phiếu trả (CP06 lát 7b)
  exports: [SupplierReturnsService],
})
export class PurchasingModule {}
