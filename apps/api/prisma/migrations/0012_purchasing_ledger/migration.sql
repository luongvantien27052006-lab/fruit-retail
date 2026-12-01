-- CreateEnum
CREATE TYPE "core"."DocumentStatus" AS ENUM ('DRAFT', 'PENDING_APPROVAL', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "core"."BatchStatus" AS ENUM ('ACTIVE', 'PENDING_COST', 'DEPLETED', 'WRITTEN_OFF');

-- CreateEnum
CREATE TYPE "core"."MovementType" AS ENUM ('PURCHASE_IN', 'PURCHASE_RETURN', 'TRANSFER_OUT', 'TRANSFER_IN', 'TRANSFER_VARIANCE', 'SALE_POS', 'SALE_APP', 'SALE_WHOLESALE', 'RETURN_IN', 'BUNDLE_CONSUME', 'PROCESS_CONSUME', 'PROCESS_OUTPUT', 'SAMPLING', 'SPOILAGE', 'STOCKTAKE_ADJ', 'INTERNAL_USE', 'OPENING_BALANCE', 'COST_ADJUST');

-- CreateEnum
CREATE TYPE "core"."AllocationMethod" AS ENUM ('NET_WEIGHT', 'VALUE', 'CONTAINERS', 'EQUAL', 'MANUAL');

-- CreateEnum
CREATE TYPE "core"."CostPayer" AS ENUM ('SUPPLIER', 'OTHER');

-- CreateEnum
CREATE TYPE "core"."QcResult" AS ENUM ('PASS', 'PARTIAL', 'FAIL');

-- CreateTable
CREATE TABLE "core"."landed_cost_types" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "default_method" "core"."AllocationMethod" NOT NULL DEFAULT 'NET_WEIGHT',
    "default_payer" "core"."CostPayer" NOT NULL DEFAULT 'OTHER',
    "refundable_on_return" BOOLEAN NOT NULL DEFAULT false,
    "sort" INTEGER NOT NULL DEFAULT 0,
    "archived_at" TIMESTAMPTZ(6),

    CONSTRAINT "landed_cost_types_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "core"."goods_receipts" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "supplier_id" UUID NOT NULL,
    "location_id" UUID NOT NULL,
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "invoice_ref" TEXT,
    "note" TEXT,
    "status" "core"."DocumentStatus" NOT NULL DEFAULT 'DRAFT',
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),
    "completed_by" UUID,
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by" UUID,
    "cancel_reason" TEXT,

    CONSTRAINT "goods_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."goods_receipt_lines" (
    "id" UUID NOT NULL,
    "receipt_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "sku_id" UUID NOT NULL,
    "sku_unit_id" UUID,
    "container_type_id" UUID,
    "containers" INTEGER NOT NULL DEFAULT 0,
    "container_tare_g" INTEGER NOT NULL DEFAULT 0,
    "gross_g" INTEGER NOT NULL DEFAULT 0,
    "net_g" INTEGER NOT NULL DEFAULT 0,
    "units" INTEGER,
    "avg_piece_g" INTEGER,
    "brix_x10" SMALLINT[],
    "ripeness_stage" SMALLINT,
    "qc_result" "core"."QcResult" NOT NULL DEFAULT 'PASS',
    "rejected_g" INTEGER NOT NULL DEFAULT 0,
    "rejected_units" INTEGER NOT NULL DEFAULT 0,
    "reject_reason" TEXT,
    "invoice_price_per_kg" BIGINT,
    "invoice_price_per_unit" BIGINT,
    "expiry_date" DATE,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "goods_receipt_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."inventory_batches" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "sku_id" UUID NOT NULL,
    "supplier_id" UUID,
    "receipt_line_id" UUID,
    "received_at" TIMESTAMPTZ(6) NOT NULL,
    "expiry_date" DATE,
    "alert_date" DATE,
    "stop_sell_app_date" DATE,
    "ripeness_stage" SMALLINT,
    "brix_avg_x10" SMALLINT,
    "avg_piece_g" INTEGER,
    "qty_in_g" BIGINT NOT NULL DEFAULT 0,
    "qty_in_units" INTEGER NOT NULL DEFAULT 0,
    "invoice_amount" BIGINT,
    "landed_extra_amount" BIGINT NOT NULL DEFAULT 0,
    "status" "core"."BatchStatus" NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."landed_cost_entries" (
    "id" UUID NOT NULL,
    "receipt_id" UUID NOT NULL,
    "type_code" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "method" "core"."AllocationMethod" NOT NULL,
    "payer" "core"."CostPayer" NOT NULL,
    "note" TEXT,
    "allocated_at" TIMESTAMPTZ(6),
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "landed_cost_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."landed_cost_allocations" (
    "entry_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "amount" BIGINT NOT NULL,

    CONSTRAINT "landed_cost_allocations_pkey" PRIMARY KEY ("entry_id","batch_id")
);

-- CreateTable
CREATE TABLE "core"."supplier_returns" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "supplier_id" UUID NOT NULL,
    "receipt_id" UUID,
    "location_id" UUID NOT NULL,
    "reason" TEXT,
    "status" "core"."DocumentStatus" NOT NULL DEFAULT 'DRAFT',
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),
    "completed_by" UUID,
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by" UUID,
    "cancel_reason" TEXT,

    CONSTRAINT "supplier_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."supplier_return_lines" (
    "id" UUID NOT NULL,
    "return_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "sku_id" UUID NOT NULL,
    "qty_g" INTEGER NOT NULL DEFAULT 0,
    "qty_units" INTEGER NOT NULL DEFAULT 0,
    "refund_landed_amount" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supplier_return_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."stock_movements" (
    "id" UUID NOT NULL,
    "business_date" DATE NOT NULL,
    "location_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "sku_id" UUID NOT NULL,
    "movement_type" "core"."MovementType" NOT NULL,
    "qty_g" BIGINT NOT NULL DEFAULT 0,
    "qty_units" INTEGER NOT NULL DEFAULT 0,
    "cost_amount" BIGINT,
    "source_type" TEXT NOT NULL,
    "source_id" UUID NOT NULL,
    "source_line_id" UUID,
    "reversal_of_id" UUID,
    "reason_code" TEXT,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_movements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."stock_balances" (
    "location_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "sku_id" UUID NOT NULL,
    "on_hand_g" BIGINT NOT NULL DEFAULT 0,
    "on_hand_units" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_balances_pkey" PRIMARY KEY ("location_id","batch_id")
);

-- CreateTable
CREATE TABLE "core"."code_sequences" (
    "scope" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "next" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "code_sequences_pkey" PRIMARY KEY ("scope","day")
);

-- CreateTable
CREATE TABLE "core"."file_links" (
    "owner_type" TEXT NOT NULL,
    "owner_id" UUID NOT NULL,
    "file_id" UUID NOT NULL,
    "role" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "file_links_pkey" PRIMARY KEY ("owner_type","owner_id","file_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "goods_receipts_code_key" ON "core"."goods_receipts"("code");

-- CreateIndex
CREATE INDEX "goods_receipts_status_received_at_idx" ON "core"."goods_receipts"("status", "received_at");

-- CreateIndex
CREATE INDEX "goods_receipts_supplier_id_received_at_idx" ON "core"."goods_receipts"("supplier_id", "received_at");

-- CreateIndex
CREATE INDEX "goods_receipt_lines_sku_id_idx" ON "core"."goods_receipt_lines"("sku_id");

-- CreateIndex
CREATE UNIQUE INDEX "goods_receipt_lines_receipt_id_line_no_key" ON "core"."goods_receipt_lines"("receipt_id", "line_no");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_batches_code_key" ON "core"."inventory_batches"("code");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_batches_receipt_line_id_key" ON "core"."inventory_batches"("receipt_line_id");

-- CreateIndex
CREATE INDEX "inventory_batches_sku_id_expiry_date_idx" ON "core"."inventory_batches"("sku_id", "expiry_date");

-- CreateIndex
CREATE INDEX "inventory_batches_status_idx" ON "core"."inventory_batches"("status");

-- CreateIndex
CREATE INDEX "landed_cost_entries_receipt_id_idx" ON "core"."landed_cost_entries"("receipt_id");

-- CreateIndex
CREATE INDEX "landed_cost_allocations_batch_id_idx" ON "core"."landed_cost_allocations"("batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_returns_code_key" ON "core"."supplier_returns"("code");

-- CreateIndex
CREATE INDEX "supplier_returns_status_created_at_idx" ON "core"."supplier_returns"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_return_lines_return_id_batch_id_key" ON "core"."supplier_return_lines"("return_id", "batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "stock_movements_reversal_of_id_key" ON "core"."stock_movements"("reversal_of_id");

-- CreateIndex
CREATE INDEX "stock_movements_batch_id_location_id_created_at_idx" ON "core"."stock_movements"("batch_id", "location_id", "created_at");

-- CreateIndex
CREATE INDEX "stock_movements_business_date_location_id_idx" ON "core"."stock_movements"("business_date", "location_id");

-- CreateIndex
CREATE INDEX "stock_movements_source_type_source_id_idx" ON "core"."stock_movements"("source_type", "source_id");

-- CreateIndex
CREATE INDEX "stock_balances_sku_id_location_id_idx" ON "core"."stock_balances"("sku_id", "location_id");

-- CreateIndex
CREATE INDEX "file_links_file_id_idx" ON "core"."file_links"("file_id");

-- AddForeignKey
ALTER TABLE "core"."goods_receipts" ADD CONSTRAINT "goods_receipts_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "core"."suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."goods_receipts" ADD CONSTRAINT "goods_receipts_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "core"."locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."goods_receipts" ADD CONSTRAINT "goods_receipts_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "core"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."goods_receipt_lines" ADD CONSTRAINT "goods_receipt_lines_receipt_id_fkey" FOREIGN KEY ("receipt_id") REFERENCES "core"."goods_receipts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."goods_receipt_lines" ADD CONSTRAINT "goods_receipt_lines_sku_id_fkey" FOREIGN KEY ("sku_id") REFERENCES "core"."skus"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."goods_receipt_lines" ADD CONSTRAINT "goods_receipt_lines_sku_unit_id_fkey" FOREIGN KEY ("sku_unit_id") REFERENCES "core"."sku_units"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."goods_receipt_lines" ADD CONSTRAINT "goods_receipt_lines_container_type_id_fkey" FOREIGN KEY ("container_type_id") REFERENCES "core"."container_types"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."inventory_batches" ADD CONSTRAINT "inventory_batches_sku_id_fkey" FOREIGN KEY ("sku_id") REFERENCES "core"."skus"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."inventory_batches" ADD CONSTRAINT "inventory_batches_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "core"."suppliers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."inventory_batches" ADD CONSTRAINT "inventory_batches_receipt_line_id_fkey" FOREIGN KEY ("receipt_line_id") REFERENCES "core"."goods_receipt_lines"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."landed_cost_entries" ADD CONSTRAINT "landed_cost_entries_receipt_id_fkey" FOREIGN KEY ("receipt_id") REFERENCES "core"."goods_receipts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."landed_cost_entries" ADD CONSTRAINT "landed_cost_entries_type_code_fkey" FOREIGN KEY ("type_code") REFERENCES "core"."landed_cost_types"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."landed_cost_allocations" ADD CONSTRAINT "landed_cost_allocations_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "core"."landed_cost_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."landed_cost_allocations" ADD CONSTRAINT "landed_cost_allocations_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "core"."inventory_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."supplier_returns" ADD CONSTRAINT "supplier_returns_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "core"."suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."supplier_returns" ADD CONSTRAINT "supplier_returns_receipt_id_fkey" FOREIGN KEY ("receipt_id") REFERENCES "core"."goods_receipts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."supplier_returns" ADD CONSTRAINT "supplier_returns_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "core"."locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."supplier_returns" ADD CONSTRAINT "supplier_returns_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "core"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."supplier_return_lines" ADD CONSTRAINT "supplier_return_lines_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "core"."supplier_returns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."supplier_return_lines" ADD CONSTRAINT "supplier_return_lines_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "core"."inventory_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."supplier_return_lines" ADD CONSTRAINT "supplier_return_lines_sku_id_fkey" FOREIGN KEY ("sku_id") REFERENCES "core"."skus"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."stock_movements" ADD CONSTRAINT "stock_movements_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "core"."locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."stock_movements" ADD CONSTRAINT "stock_movements_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "core"."inventory_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."stock_movements" ADD CONSTRAINT "stock_movements_sku_id_fkey" FOREIGN KEY ("sku_id") REFERENCES "core"."skus"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."stock_movements" ADD CONSTRAINT "stock_movements_reversal_of_id_fkey" FOREIGN KEY ("reversal_of_id") REFERENCES "core"."stock_movements"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."stock_balances" ADD CONSTRAINT "stock_balances_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "core"."locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."stock_balances" ADD CONSTRAINT "stock_balances_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "core"."inventory_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."stock_balances" ADD CONSTRAINT "stock_balances_sku_id_fkey" FOREIGN KEY ("sku_id") REFERENCES "core"."skus"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."file_links" ADD CONSTRAINT "file_links_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "core"."files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- CreateIndex (review vòng 1: chỉ mục khóa ngoại)
CREATE INDEX "goods_receipts_location_id_idx" ON "core"."goods_receipts"("location_id");
CREATE INDEX "inventory_batches_supplier_id_idx" ON "core"."inventory_batches"("supplier_id");
CREATE INDEX "supplier_returns_supplier_id_created_at_idx" ON "core"."supplier_returns"("supplier_id", "created_at");
CREATE INDEX "supplier_returns_receipt_id_idx" ON "core"."supplier_returns"("receipt_id");
CREATE INDEX "supplier_return_lines_batch_id_idx" ON "core"."supplier_return_lines"("batch_id");
CREATE INDEX "stock_balances_batch_id_idx" ON "core"."stock_balances"("batch_id");

-- ═══════════════════════════════ SQL tay (ADR-020) — CP05 lát 1 ═══════════════════════════════
-- Mua hàng (M05) + lõi sổ kho (NC-31). Tiền / khối lượng nguyên (ADR-004); sổ kho chỉ-thêm (ADR-005); vòng đời
-- chứng từ §21.3.2; quyền theo cột (ADR-011).

-- ── 1. Ràng buộc dữ liệu ──
ALTER TABLE core.landed_cost_types
  ADD CONSTRAINT landed_cost_types_code CHECK (code ~ '^[A-Z][A-Z0-9_]{0,31}$'),
  ADD CONSTRAINT landed_cost_types_name CHECK (length(btrim(name)) BETWEEN 1 AND 100);

ALTER TABLE core.goods_receipts
  ADD CONSTRAINT goods_receipts_code CHECK (code ~ '^PN[0-9]{6}-[0-9]{1,6}$'),
  ADD CONSTRAINT goods_receipts_invoice_ref CHECK (invoice_ref IS NULL OR length(invoice_ref) <= 64),
  ADD CONSTRAINT goods_receipts_note CHECK (note IS NULL OR length(note) <= 2000),
  ADD CONSTRAINT goods_receipts_lifecycle CHECK (
    (status IN ('DRAFT', 'PENDING_APPROVAL') AND num_nonnulls(completed_at, completed_by, cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'COMPLETED' AND completed_at IS NOT NULL AND completed_by IS NOT NULL
        AND num_nonnulls(cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'CANCELLED' AND completed_at IS NOT NULL AND cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL
        AND cancel_reason IS NOT NULL AND length(btrim(cancel_reason)) BETWEEN 3 AND 500));

ALTER TABLE core.goods_receipt_lines
  ADD CONSTRAINT goods_receipt_lines_line_no CHECK (line_no BETWEEN 1 AND 500),
  ADD CONSTRAINT goods_receipt_lines_weights CHECK (
    containers BETWEEN 0 AND 100000 AND container_tare_g BETWEEN 0 AND 100000 AND gross_g BETWEEN 0 AND 100000000
    AND net_g = gross_g - containers::bigint * container_tare_g AND net_g >= 0),
  ADD CONSTRAINT goods_receipt_lines_units CHECK (
    (units IS NULL OR units BETWEEN 0 AND 10000000) AND (avg_piece_g IS NULL OR avg_piece_g BETWEEN 1 AND 100000)),
  ADD CONSTRAINT goods_receipt_lines_reject CHECK (
    rejected_g BETWEEN 0 AND net_g AND rejected_units >= 0 AND (units IS NULL OR rejected_units <= units)
    AND (reject_reason IS NULL OR length(reject_reason) <= 500)),
  ADD CONSTRAINT goods_receipt_lines_qc CHECK (
    (qc_result = 'PASS' AND rejected_g = 0 AND rejected_units = 0)
    OR (qc_result = 'PARTIAL' AND (rejected_g > 0 OR rejected_units > 0))
    OR (qc_result = 'FAIL')),
  ADD CONSTRAINT goods_receipt_lines_brix CHECK (
    cardinality(brix_x10) <= 3 AND 0 <= ALL (brix_x10) AND 400 >= ALL (brix_x10)),
  ADD CONSTRAINT goods_receipt_lines_ripeness CHECK (ripeness_stage IS NULL OR ripeness_stage BETWEEN 1 AND 5),
  ADD CONSTRAINT goods_receipt_lines_price CHECK (
    num_nonnulls(invoice_price_per_kg, invoice_price_per_unit) <= 1
    AND (invoice_price_per_kg IS NULL OR invoice_price_per_kg BETWEEN 1 AND 1000000000)
    AND (invoice_price_per_unit IS NULL OR invoice_price_per_unit BETWEEN 1 AND 1000000000));

ALTER TABLE core.inventory_batches
  ADD CONSTRAINT inventory_batches_code CHECK (code ~ '^B[0-9]{6}-[0-9]{1,6}$'),
  ADD CONSTRAINT inventory_batches_qty CHECK (qty_in_g >= 0 AND qty_in_units >= 0 AND (qty_in_g > 0 OR qty_in_units > 0)),
  ADD CONSTRAINT inventory_batches_dates CHECK (
    (alert_date IS NULL OR expiry_date IS NULL OR alert_date <= expiry_date)
    AND (stop_sell_app_date IS NULL OR expiry_date IS NULL OR stop_sell_app_date <= expiry_date)),
  ADD CONSTRAINT inventory_batches_cost CHECK (
    (invoice_amount IS NULL OR invoice_amount BETWEEN 0 AND 1000000000000) AND landed_extra_amount BETWEEN 0 AND 1000000000000
    AND (status <> 'PENDING_COST' OR invoice_amount IS NULL)
    AND (status <> 'ACTIVE' OR invoice_amount IS NOT NULL)),  -- lô chưa có giá phải hiện là "chờ giá"
  ADD CONSTRAINT inventory_batches_ripeness CHECK (ripeness_stage IS NULL OR ripeness_stage BETWEEN 1 AND 5),
  ADD CONSTRAINT inventory_batches_brix CHECK (brix_avg_x10 IS NULL OR brix_avg_x10 BETWEEN 0 AND 400);

ALTER TABLE core.landed_cost_entries
  ADD CONSTRAINT landed_cost_entries_amount CHECK (amount BETWEEN 1 AND 1000000000000),
  ADD CONSTRAINT landed_cost_entries_note CHECK (note IS NULL OR length(note) <= 500);
ALTER TABLE core.landed_cost_allocations
  ADD CONSTRAINT landed_cost_allocations_amount CHECK (amount BETWEEN 0 AND 1000000000000);

ALTER TABLE core.supplier_returns
  ADD CONSTRAINT supplier_returns_code CHECK (code ~ '^PT[0-9]{6}-[0-9]{1,6}$'),
  ADD CONSTRAINT supplier_returns_reason CHECK (reason IS NULL OR length(reason) <= 500),
  ADD CONSTRAINT supplier_returns_lifecycle CHECK (
    (status IN ('DRAFT', 'PENDING_APPROVAL') AND num_nonnulls(completed_at, completed_by, cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'COMPLETED' AND completed_at IS NOT NULL AND completed_by IS NOT NULL
        AND num_nonnulls(cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'CANCELLED' AND completed_at IS NOT NULL AND cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL
        AND cancel_reason IS NOT NULL AND length(btrim(cancel_reason)) BETWEEN 3 AND 500));
ALTER TABLE core.supplier_return_lines
  ADD CONSTRAINT supplier_return_lines_qty CHECK (qty_g >= 0 AND qty_units >= 0 AND (qty_g > 0 OR qty_units > 0)),
  ADD CONSTRAINT supplier_return_lines_refund CHECK (refund_landed_amount BETWEEN 0 AND 1000000000000);

-- Sổ kho: dấu theo loại; bút toán đảo ngược dấu; COST_ADJUST chỉ có tiền
ALTER TABLE core.stock_movements
  ADD CONSTRAINT stock_movements_source_type CHECK (source_type ~ '^[a-z_]{1,40}$'),
  ADD CONSTRAINT stock_movements_sign CHECK (
    CASE
      WHEN movement_type = 'COST_ADJUST' THEN qty_g = 0 AND qty_units = 0 AND cost_amount IS NOT NULL AND cost_amount <> 0
      -- giá vốn cùng chiều với lượng (NULL ⇒ lô chờ giá)
      WHEN movement_type IN ('PURCHASE_IN', 'TRANSFER_IN', 'RETURN_IN', 'PROCESS_OUTPUT', 'OPENING_BALANCE') THEN
        (qty_g <> 0 OR qty_units <> 0) AND
        (CASE WHEN reversal_of_id IS NULL THEN qty_g >= 0 AND qty_units >= 0 AND COALESCE(cost_amount, 0) >= 0
              ELSE qty_g <= 0 AND qty_units <= 0 AND COALESCE(cost_amount, 0) <= 0 END)
      WHEN movement_type IN ('PURCHASE_RETURN', 'TRANSFER_OUT', 'SALE_POS', 'SALE_APP', 'SALE_WHOLESALE',
                             'BUNDLE_CONSUME', 'PROCESS_CONSUME', 'SAMPLING', 'SPOILAGE', 'INTERNAL_USE') THEN
        (qty_g <> 0 OR qty_units <> 0) AND
        (CASE WHEN reversal_of_id IS NULL THEN qty_g <= 0 AND qty_units <= 0 AND COALESCE(cost_amount, 0) <= 0
              ELSE qty_g >= 0 AND qty_units >= 0 AND COALESCE(cost_amount, 0) >= 0 END)
      ELSE qty_g <> 0 OR qty_units <> 0  -- TRANSFER_VARIANCE, STOCKTAKE_ADJ: hai chiều
    END);
-- mỗi dòng chứng từ ghi một phát sinh gốc (chống ghi trùng khi gọi lại — ERD §6.1)
-- Cố ý: dòng nguồn đã đảo cũng không ghi gốc lại được — hủy rồi làm lại phải tạo chứng từ mới (dòng mới).
CREATE UNIQUE INDEX stock_movements_source_once ON core.stock_movements
  (source_type, source_id, source_line_id, movement_type, batch_id, location_id) NULLS NOT DISTINCT
  WHERE reversal_of_id IS NULL;
-- FEFO (ERD): lô đang bán của mặt hàng theo hạn dùng
CREATE INDEX inventory_batches_fefo ON core.inventory_batches (sku_id, expiry_date, received_at) WHERE status = 'ACTIVE';

ALTER TABLE core.code_sequences
  ADD CONSTRAINT code_sequences_scope CHECK (scope ~ '^[A-Z]{1,4}$'),
  ADD CONSTRAINT code_sequences_next CHECK (next BETWEEN 1 AND 1000000);
ALTER TABLE core.file_links
  ADD CONSTRAINT file_links_owner CHECK (owner_type IN ('goods_receipt', 'goods_receipt_line', 'supplier_return')),
  ADD CONSTRAINT file_links_role CHECK (role IN ('DOCUMENT', 'GOODS', 'QC'));

-- ── 2. Sổ kho chỉ-thêm + bút toán đảo + số dư cùng transaction ──
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON core.stock_movements
  FOR EACH ROW EXECUTE FUNCTION core.raise_immutable();
CREATE TRIGGER immutable_truncate BEFORE TRUNCATE ON core.stock_movements
  FOR EACH STATEMENT EXECUTE FUNCTION core.raise_immutable();

-- Mặt hàng của phát sinh = mặt hàng của lô; bút toán đảo phải khớp bản gốc (cùng lô / vị trí / loại / nguồn, trái dấu,
-- tiền trái dấu); không đảo một bút toán đảo. Thời điểm do server đặt.
CREATE OR REPLACE FUNCTION core.stock_movements_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE o core.stock_movements%ROWTYPE; b_sku uuid;
BEGIN
  NEW.created_at := now();
  SELECT sku_id INTO b_sku FROM core.inventory_batches WHERE id = NEW.batch_id;
  IF b_sku IS DISTINCT FROM NEW.sku_id THEN
    RAISE EXCEPTION 'stock_movements: mặt hàng không khớp lô' USING ERRCODE = '23514';
  END IF;
  IF NEW.reversal_of_id IS NOT NULL THEN
    SELECT * INTO o FROM core.stock_movements WHERE id = NEW.reversal_of_id;
    IF NOT FOUND OR o.reversal_of_id IS NOT NULL
       OR o.batch_id <> NEW.batch_id OR o.location_id <> NEW.location_id OR o.sku_id <> NEW.sku_id
       OR o.movement_type <> NEW.movement_type OR o.source_type <> NEW.source_type OR o.source_id <> NEW.source_id
       OR o.source_line_id IS DISTINCT FROM NEW.source_line_id
       OR NEW.qty_g <> -o.qty_g OR NEW.qty_units <> -o.qty_units
       OR NEW.cost_amount IS DISTINCT FROM -o.cost_amount THEN
      RAISE EXCEPTION 'stock_movements: bút toán đảo không khớp bản gốc' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_movements_guard BEFORE INSERT ON core.stock_movements
  FOR EACH ROW EXECUTE FUNCTION core.stock_movements_guard();

-- Số dư: CHỈ ghi qua sổ kho (app_rw không có quyền ghi stock_balances — hàm SECURITY DEFINER). Kho tổng không âm (§5.1).
-- Thứ tự khóa (ERD §6.2): upsert số dư chạy trong trigger ⇒ thứ tự INSERT phát sinh quyết định thứ tự khóa; tầng dịch vụ
-- PHẢI chèn phát sinh của một chứng từ theo (location_id, batch_id) tăng dần.
CREATE OR REPLACE FUNCTION core.stock_balances_apply() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE g bigint; u integer; wh uuid;
BEGIN
  IF NEW.qty_g = 0 AND NEW.qty_units = 0 THEN RETURN NULL; END IF;  -- COST_ADJUST
  INSERT INTO core.stock_balances AS b (location_id, batch_id, sku_id, on_hand_g, on_hand_units, version, updated_at)
  VALUES (NEW.location_id, NEW.batch_id, NEW.sku_id, NEW.qty_g, NEW.qty_units, 1, now())
  ON CONFLICT (location_id, batch_id) DO UPDATE
    SET on_hand_g = b.on_hand_g + EXCLUDED.on_hand_g, on_hand_units = b.on_hand_units + EXCLUDED.on_hand_units,
        version = b.version + 1, updated_at = now()
  RETURNING on_hand_g, on_hand_units INTO g, u;
  IF g < 0 OR u < 0 THEN
    SELECT warehouse_id INTO wh FROM core.locations WHERE id = NEW.location_id;
    IF wh IS NOT NULL THEN
      RAISE EXCEPTION 'stock_balances: kho tổng không được âm tồn' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION core.stock_balances_apply() FROM PUBLIC;
-- Khóa số dư của các lô (thứ tự vị trí, lô tăng dần) trước khi kiểm "đã xuất tiếp" (hủy chứng từ — T29). app_rw không có
-- quyền UPDATE trên stock_balances nên không tự SELECT … FOR UPDATE được; hàm chỉ khóa, không đọc / ghi dữ liệu.
CREATE OR REPLACE FUNCTION core.lock_stock_balances(p_batch_ids uuid[]) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM core.stock_balances WHERE batch_id = ANY (p_batch_ids) ORDER BY location_id, batch_id FOR UPDATE;
END $$;
REVOKE ALL ON FUNCTION core.lock_stock_balances(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.lock_stock_balances(uuid[]) TO app_rw;
CREATE TRIGGER stock_balances_apply AFTER INSERT ON core.stock_movements
  FOR EACH ROW EXECUTE FUNCTION core.stock_balances_apply();

-- ── 3. Vòng đời chứng từ (§21.3.2): chỉ phiếu tạm sửa / xóa được; chuyển trạng thái hợp lệ ──
CREATE OR REPLACE FUNCTION core.document_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'DRAFT' THEN
      RAISE EXCEPTION '%: chỉ xóa được phiếu tạm', TG_TABLE_NAME USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION '%: chứng từ mới phải là phiếu tạm', TG_TABLE_NAME USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE
  IF OLD.status = 'CANCELLED' THEN
    RAISE EXCEPTION '%: chứng từ đã hủy không sửa được', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'COMPLETED' THEN
    IF NEW.status <> 'CANCELLED' THEN
      RAISE EXCEPTION '%: chứng từ đã hoàn thành chỉ có thể hủy', TG_TABLE_NAME USING ERRCODE = '23514';
    END IF;
    -- hủy: chỉ đổi trạng thái + thông tin hủy
    IF (to_jsonb(NEW) - ARRAY['status', 'cancelled_at', 'cancelled_by', 'cancel_reason', 'updated_at', 'version'])
       <> (to_jsonb(OLD) - ARRAY['status', 'cancelled_at', 'cancelled_by', 'cancel_reason', 'updated_at', 'version']) THEN
      RAISE EXCEPTION '%: chứng từ đã hoàn thành không sửa được', TG_TABLE_NAME USING ERRCODE = '23514';
    END IF;
    NEW.cancelled_at := now();
    RETURN NEW;
  END IF;
  -- DRAFT (PENDING_APPROVAL chưa dùng ở CP05 — §21.3.2 chỉ có phiếu tạm / hoàn thành / hủy; mở khi có luồng duyệt)
  IF NEW.status = 'PENDING_APPROVAL' OR OLD.status = 'PENDING_APPROVAL' THEN
    RAISE EXCEPTION '%: trạng thái chờ duyệt chưa được dùng', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'CANCELLED' THEN
    RAISE EXCEPTION '%: phiếu tạm thì xóa, không hủy', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'COMPLETED' THEN NEW.completed_at := now(); END IF;
  RETURN NEW;
END $$;

-- dòng / chi phí / liên kết ảnh: chỉ khi chứng từ cha còn phiếu tạm (chi phí đến muộn đi qua cột allocated_at — mục 4)
CREATE OR REPLACE FUNCTION core.document_child_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE st core."DocumentStatus"; parent uuid; r_supplier uuid; b_sku uuid; b_supplier uuid;
BEGIN
  -- MỌI truy cập NEW.x / OLD.x nằm trong nhánh của đúng bảng: PL/pgSQL lấy trường bản ghi trước khi tính biểu thức
  -- (kể cả vế sau của AND) ⇒ viết NEW.return_id ở nơi bảng không có cột đó sẽ lỗi 42703.
  IF TG_TABLE_NAME = 'goods_receipt_lines' THEN
    IF TG_OP = 'DELETE' THEN parent := OLD.receipt_id; ELSE parent := NEW.receipt_id; END IF;
    SELECT status INTO st FROM core.goods_receipts WHERE id = parent;
    IF TG_OP = 'UPDATE' THEN
      IF NEW.receipt_id <> OLD.receipt_id THEN
        RAISE EXCEPTION 'goods_receipt_lines: không chuyển dòng sang phiếu khác' USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSE
    IF TG_OP = 'DELETE' THEN parent := OLD.return_id; ELSE parent := NEW.return_id; END IF;
    SELECT status, supplier_id INTO st, r_supplier FROM core.supplier_returns WHERE id = parent;
    IF TG_OP = 'UPDATE' THEN
      IF NEW.return_id <> OLD.return_id OR NEW.batch_id <> OLD.batch_id OR NEW.sku_id <> OLD.sku_id THEN
        RAISE EXCEPTION 'supplier_return_lines: không đổi phiếu / lô / mặt hàng của dòng' USING ERRCODE = '23514';
      END IF;
    END IF;
    IF TG_OP = 'INSERT' THEN
      -- mặt hàng của dòng = mặt hàng của lô; lô phải của đúng nhà cung cấp trên phiếu trả
      SELECT sku_id, supplier_id INTO b_sku, b_supplier FROM core.inventory_batches WHERE id = NEW.batch_id;
      IF b_sku IS DISTINCT FROM NEW.sku_id THEN
        RAISE EXCEPTION 'supplier_return_lines: mặt hàng không khớp lô' USING ERRCODE = '23514';
      END IF;
      IF b_supplier IS DISTINCT FROM r_supplier THEN
        RAISE EXCEPTION 'supplier_return_lines: lô không phải của nhà cung cấp trên phiếu trả' USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  -- xóa dây chuyền khi xóa phiếu tạm: cha đã bị xóa trong cùng lệnh ⇒ không còn dòng cha
  IF st IS NULL AND TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF st IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION '%: chứng từ không còn là phiếu tạm', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

-- Lô: nguồn khớp dòng nhận (mặt hàng, nhà cung cấp); trạng thái chuyển hợp lệ. WRITTEN_OFF là cuối ở CP05 (CP06 xem lại
-- nếu hủy chứng từ hủy hàng cần mở lại lô).
CREATE OR REPLACE FUNCTION core.inventory_batches_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE l_sku uuid; r_supplier uuid; r_status core."DocumentStatus";
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.receipt_line_id IS NOT NULL THEN
      SELECT l.sku_id, r.supplier_id, r.status INTO l_sku, r_supplier, r_status
        FROM core.goods_receipt_lines l JOIN core.goods_receipts r ON r.id = l.receipt_id WHERE l.id = NEW.receipt_line_id;
      -- lô tạo SAU khi phiếu hoàn thành (dòng đã khóa ⇒ mặt hàng của dòng không đổi được nữa)
      IF r_status IS DISTINCT FROM 'COMPLETED' THEN
        RAISE EXCEPTION 'inventory_batches: phiếu nhận chưa hoàn thành' USING ERRCODE = '23514';
      END IF;
      IF l_sku IS DISTINCT FROM NEW.sku_id OR r_supplier IS DISTINCT FROM NEW.supplier_id THEN
        RAISE EXCEPTION 'inventory_batches: mặt hàng / nhà cung cấp không khớp dòng nhận' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status <> OLD.status THEN
    IF OLD.status = 'WRITTEN_OFF' OR (NEW.status = 'PENDING_COST' AND OLD.status NOT IN ('PENDING_COST', 'DEPLETED')) THEN
      RAISE EXCEPTION 'inventory_batches: không chuyển trạng thái lô từ % sang %', OLD.status, NEW.status
        USING ERRCODE = '23514';
    END IF;
  END IF;
  IF OLD.invoice_amount IS NOT NULL AND NEW.invoice_amount IS NULL THEN
    RAISE EXCEPTION 'inventory_batches: không xóa giá nhập đã có' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER inventory_batches_guard BEFORE INSERT OR UPDATE ON core.inventory_batches
  FOR EACH ROW EXECUTE FUNCTION core.inventory_batches_guard();

-- Liên kết ảnh chứng từ (bằng chứng khi tranh chấp với nhà cung cấp): chủ phải tồn tại; thêm khi phiếu tạm / đã hoàn
-- thành; chỉ gỡ khi phiếu tạm; không sửa.
CREATE OR REPLACE FUNCTION core.file_links_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE st core."DocumentStatus"; o_type text; o_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'file_links: liên kết không sửa được' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN o_type := OLD.owner_type; o_id := OLD.owner_id; ELSE o_type := NEW.owner_type; o_id := NEW.owner_id; END IF;
  IF o_type = 'goods_receipt' THEN
    SELECT status INTO st FROM core.goods_receipts WHERE id = o_id;
  ELSIF o_type = 'goods_receipt_line' THEN
    SELECT r.status INTO st FROM core.goods_receipt_lines l JOIN core.goods_receipts r ON r.id = l.receipt_id WHERE l.id = o_id;
  ELSIF o_type = 'supplier_return' THEN
    SELECT status INTO st FROM core.supplier_returns WHERE id = o_id;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF st IS NULL OR st NOT IN ('DRAFT', 'COMPLETED') THEN
      RAISE EXCEPTION 'file_links: chứng từ không tồn tại hoặc đã hủy' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- DELETE: chứng từ tạm (hoặc chủ đã bị xóa cùng phiếu tạm)
  IF st IS NOT NULL AND st <> 'DRAFT' THEN
    RAISE EXCEPTION 'file_links: chứng từ đã hoàn thành / hủy không gỡ ảnh được' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER file_links_guard BEFORE INSERT OR UPDATE OR DELETE ON core.file_links
  FOR EACH ROW EXECUTE FUNCTION core.file_links_guard();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['core.goods_receipts', 'core.supplier_returns'] LOOP
    EXECUTE format('CREATE TRIGGER document_guard BEFORE INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION core.document_guard()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['core.goods_receipt_lines', 'core.supplier_return_lines'] LOOP
    EXECUTE format('CREATE TRIGGER document_child_guard BEFORE INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION core.document_child_guard()', t);
  END LOOP;
END $$;

-- ── 4. Chi phí nhập: phân bổ chỉ thêm, tổng phần = đúng số tiền khoản; lô giữ tổng phân bổ khớp (kiểm lúc COMMIT) ──
CREATE OR REPLACE FUNCTION core.landed_cost_entries_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE st core."DocumentStatus";
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT status INTO st FROM core.goods_receipts WHERE id = OLD.receipt_id;
    IF OLD.allocated_at IS NOT NULL OR (st IS NOT NULL AND st <> 'DRAFT') THEN
      RAISE EXCEPTION 'landed_cost_entries: khoản đã phân bổ / phiếu đã hoàn thành không xóa được' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.allocated_at IS NOT NULL THEN
      RAISE EXCEPTION 'landed_cost_entries: khoản đã phân bổ không sửa được' USING ERRCODE = '23514';
    END IF;
  END IF;
  SELECT status INTO st FROM core.goods_receipts WHERE id = NEW.receipt_id;
  IF st IS NULL OR st NOT IN ('DRAFT', 'COMPLETED') THEN
    RAISE EXCEPTION 'landed_cost_entries: phiếu nhận không ở trạng thái phiếu tạm / đã hoàn thành' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.allocated_at IS NOT NULL THEN NEW.allocated_at := now(); END IF;
    RETURN NEW;
  END IF;
  NEW.created_at := now();
  NEW.allocated_at := NULL;  -- phân bổ là bước riêng (UPDATE sau khi chèn phần phân bổ)
  RETURN NEW;
END $$;
CREATE TRIGGER landed_cost_entries_guard BEFORE INSERT OR UPDATE OR DELETE ON core.landed_cost_entries
  FOR EACH ROW EXECUTE FUNCTION core.landed_cost_entries_guard();

CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON core.landed_cost_allocations
  FOR EACH ROW EXECUTE FUNCTION core.raise_immutable();
CREATE TRIGGER immutable_truncate BEFORE TRUNCATE ON core.landed_cost_allocations
  FOR EACH STATEMENT EXECUTE FUNCTION core.raise_immutable();

CREATE OR REPLACE FUNCTION core.landed_cost_balanced() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE e core.landed_cost_entries%ROWTYPE; s bigint; b_extra bigint; b_sum bigint; bid uuid;
BEGIN
  IF TG_TABLE_NAME = 'landed_cost_entries' THEN
    SELECT * INTO e FROM core.landed_cost_entries WHERE id = NEW.id;
  ELSE
    SELECT * INTO e FROM core.landed_cost_entries WHERE id = NEW.entry_id;
  END IF;
  IF FOUND AND e.allocated_at IS NOT NULL THEN
    SELECT COALESCE(sum(amount), 0) INTO s FROM core.landed_cost_allocations WHERE entry_id = e.id;
    IF s <> e.amount THEN
      RAISE EXCEPTION 'landed_cost_allocations: tổng phân bổ % khác số tiền khoản %', s, e.amount USING ERRCODE = '23514';
    END IF;
  ELSIF FOUND AND TG_TABLE_NAME = 'landed_cost_allocations' THEN
    RAISE EXCEPTION 'landed_cost_allocations: khoản chưa đánh dấu đã phân bổ' USING ERRCODE = '23514';
  END IF;
  -- lô: phải thuộc phiếu nhận của khoản chi phí; landed_extra_amount = Σ phần phân bổ của lô
  IF TG_TABLE_NAME = 'landed_cost_allocations' THEN
    bid := NEW.batch_id;
    IF NOT EXISTS (SELECT 1 FROM core.inventory_batches b JOIN core.goods_receipt_lines l ON l.id = b.receipt_line_id
                    WHERE b.id = bid AND l.receipt_id = e.receipt_id) THEN
      RAISE EXCEPTION 'landed_cost_allocations: lô không thuộc phiếu nhận của khoản chi phí' USING ERRCODE = '23514';
    END IF;
    PERFORM core.inventory_batch_landed_check(bid);
  END IF;
  RETURN NULL;
END $$;

-- Lô: chi phí nhập = Σ phân bổ; đổi giá nhập đã có phải kèm phát sinh COST_ADJUST của lô trong cùng transaction
-- (ADR-005: sửa giá vốn qua sổ kho). Chờ giá (NULL ⇒ có giá) không cần.
CREATE OR REPLACE FUNCTION core.inventory_batch_landed_check(bid uuid) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE b_extra bigint; b_sum bigint;
BEGIN
  SELECT landed_extra_amount INTO b_extra FROM core.inventory_batches WHERE id = bid;
  SELECT COALESCE(sum(amount), 0) INTO b_sum FROM core.landed_cost_allocations WHERE batch_id = bid;
  IF b_extra IS DISTINCT FROM b_sum THEN
    RAISE EXCEPTION 'inventory_batches: chi phí nhập của lô lệch tổng phân bổ' USING ERRCODE = '23514';
  END IF;
END $$;
-- hàm kiểm chỉ đọc (không SECURITY DEFINER), gọi từ trigger chạy dưới quyền app_rw
GRANT EXECUTE ON FUNCTION core.inventory_batch_landed_check(uuid) TO app_rw;
CREATE OR REPLACE FUNCTION core.inventory_batches_cost_check() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- lô mới mang sẵn chi phí nhập ⇒ phải có phân bổ tương ứng trong cùng transaction
    IF NEW.landed_extra_amount <> 0 THEN PERFORM core.inventory_batch_landed_check(NEW.id); END IF;
    RETURN NULL;
  END IF;
  IF NEW.landed_extra_amount IS DISTINCT FROM OLD.landed_extra_amount THEN
    PERFORM core.inventory_batch_landed_check(NEW.id);
  END IF;
  -- "cùng transaction": stock_movements_guard đặt created_at := now() = thời điểm bắt đầu transaction
  IF OLD.invoice_amount IS NOT NULL AND NEW.invoice_amount IS DISTINCT FROM OLD.invoice_amount
     AND NOT EXISTS (SELECT 1 FROM core.stock_movements
                      WHERE batch_id = NEW.id AND movement_type = 'COST_ADJUST' AND created_at = now()) THEN
    RAISE EXCEPTION 'inventory_batches: sửa giá nhập đã có phải ghi điều chỉnh giá vốn vào sổ kho' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER inventory_batches_cost_check AFTER UPDATE OF invoice_amount, landed_extra_amount
  ON core.inventory_batches DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION core.inventory_batches_cost_check();
CREATE CONSTRAINT TRIGGER inventory_batches_cost_check_insert AFTER INSERT
  ON core.inventory_batches DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION core.inventory_batches_cost_check();
CREATE CONSTRAINT TRIGGER landed_cost_balanced AFTER INSERT ON core.landed_cost_allocations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION core.landed_cost_balanced();
CREATE CONSTRAINT TRIGGER landed_cost_balanced AFTER UPDATE OF allocated_at ON core.landed_cost_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION core.landed_cost_balanced();

-- ── 5. Thời điểm do server đặt ──
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['core.goods_receipts', 'core.goods_receipt_lines', 'core.inventory_batches',
                           'core.supplier_returns', 'core.supplier_return_lines', 'core.file_links'] LOOP
    EXECUTE format('CREATE TRIGGER set_created BEFORE INSERT ON %s FOR EACH ROW EXECUTE FUNCTION core.set_created_now()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['core.goods_receipts', 'core.inventory_batches', 'core.supplier_returns'] LOOP
    EXECUTE format('CREATE TRIGGER touch_updated BEFORE UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at()', t);
  END LOOP;
END $$;

-- ── 6. Quyền (ADR-011): thu UPDATE / DELETE / TRUNCATE mặc định, mở theo cột ──
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['core.landed_cost_types', 'core.goods_receipts', 'core.goods_receipt_lines',
                           'core.inventory_batches', 'core.landed_cost_entries', 'core.landed_cost_allocations',
                           'core.supplier_returns', 'core.supplier_return_lines', 'core.stock_movements',
                           'core.stock_balances', 'core.code_sequences', 'core.file_links'] LOOP
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %s FROM app_rw', t);
  END LOOP;
END $$;
REVOKE INSERT ON core.stock_balances FROM app_rw;  -- chỉ ghi qua sổ kho (core.stock_balances_apply)
GRANT UPDATE (name, default_method, default_payer, refundable_on_return, sort, archived_at) ON core.landed_cost_types TO app_rw;
GRANT UPDATE (supplier_id, location_id, received_at, invoice_ref, note, status, version, updated_at, completed_at,
              completed_by, cancelled_at, cancelled_by, cancel_reason) ON core.goods_receipts TO app_rw;
GRANT DELETE ON core.goods_receipts TO app_rw;  -- chỉ phiếu tạm (document_guard)
GRANT UPDATE (sku_id, sku_unit_id, container_type_id, containers, container_tare_g, gross_g, net_g, units, avg_piece_g,
              brix_x10, ripeness_stage, qc_result, rejected_g, rejected_units, reject_reason, invoice_price_per_kg,
              invoice_price_per_unit, expiry_date, line_no) ON core.goods_receipt_lines TO app_rw;
GRANT DELETE ON core.goods_receipt_lines TO app_rw;
-- lô: lượng nhập, mã, mặt hàng, nguồn bất biến
GRANT UPDATE (expiry_date, alert_date, stop_sell_app_date, ripeness_stage, brix_avg_x10, avg_piece_g, invoice_amount,
              landed_extra_amount, status, version, updated_at) ON core.inventory_batches TO app_rw;
GRANT UPDATE (note, allocated_at) ON core.landed_cost_entries TO app_rw;
GRANT DELETE ON core.landed_cost_entries TO app_rw;  -- chỉ khoản chưa phân bổ của phiếu tạm (trigger)
GRANT UPDATE (supplier_id, receipt_id, location_id, reason, status, version, updated_at, completed_at, completed_by,
              cancelled_at, cancelled_by, cancel_reason) ON core.supplier_returns TO app_rw;
GRANT DELETE ON core.supplier_returns TO app_rw;
GRANT UPDATE (qty_g, qty_units, refund_landed_amount) ON core.supplier_return_lines TO app_rw;
GRANT DELETE ON core.supplier_return_lines TO app_rw;
GRANT UPDATE (next) ON core.code_sequences TO app_rw;
GRANT DELETE ON core.file_links TO app_rw;
-- stock_movements, landed_cost_allocations: chỉ SELECT, INSERT

-- ── 7. Seed loại chi phí nhập (§21.3.5) ──
INSERT INTO core.landed_cost_types (code, name, default_method, default_payer, refundable_on_return, sort) VALUES
  ('XE_LANH', 'Cước xe lạnh', 'NET_WEIGHT', 'OTHER', true, 10),
  ('BOC_XEP', 'Bốc xếp', 'CONTAINERS', 'OTHER', false, 20),
  ('KIEM_DICH', 'Phí cảng / kiểm dịch', 'VALUE', 'OTHER', true, 30),
  ('PHI_CHO', 'Phí chợ', 'NET_WEIGHT', 'OTHER', false, 40),
  ('KHAC', 'Chi phí khác', 'EQUAL', 'OTHER', false, 50);
