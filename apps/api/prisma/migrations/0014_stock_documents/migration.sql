-- CP06 lát 1: chứng từ kho — điều chuyển, kiểm kê, hủy hàng, dùng nội bộ (M06); ảnh chứng từ mở rộng; đối soát sổ kho
-- CreateEnum
CREATE TYPE "core"."TransferStatus" AS ENUM ('DRAFT', 'PICKING', 'IN_TRANSIT', 'RECEIVED', 'CLOSED', 'CANCELLED');

-- CreateTable
CREATE TABLE "core"."transfers" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "from_location_id" UUID NOT NULL,
    "to_location_id" UUID NOT NULL,
    "status" "core"."TransferStatus" NOT NULL DEFAULT 'DRAFT',
    "note" TEXT,
    "expected_at" TIMESTAMPTZ(6),
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "shipped_at" TIMESTAMPTZ(6),
    "shipped_by" UUID,
    "received_at" TIMESTAMPTZ(6),
    "received_by" UUID,
    "closed_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by" UUID,
    "cancel_reason" TEXT,

    CONSTRAINT "transfers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."transfer_lines" (
    "id" UUID NOT NULL,
    "transfer_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "batch_id" UUID NOT NULL,
    "sku_id" UUID NOT NULL,
    "requested_g" BIGINT NOT NULL DEFAULT 0,
    "requested_units" INTEGER NOT NULL DEFAULT 0,
    "shipped_g" BIGINT,
    "shipped_units" INTEGER,
    "received_g" BIGINT,
    "received_units" INTEGER,
    "variance_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "transfer_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."stocktakes" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "location_id" UUID NOT NULL,
    "status" "core"."DocumentStatus" NOT NULL DEFAULT 'DRAFT',
    "blind" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "variance_value" BIGINT,
    "variance_bp" INTEGER,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submitted_at" TIMESTAMPTZ(6),
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "completed_by" UUID,
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by" UUID,
    "cancel_reason" TEXT,

    CONSTRAINT "stocktakes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."stocktake_lines" (
    "id" UUID NOT NULL,
    "stocktake_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "sku_id" UUID NOT NULL,
    "book_g" BIGINT NOT NULL DEFAULT 0,
    "book_units" INTEGER NOT NULL DEFAULT 0,
    "counted_g" BIGINT,
    "counted_units" INTEGER,
    "spoiled_g" BIGINT NOT NULL DEFAULT 0,
    "spoiled_units" INTEGER NOT NULL DEFAULT 0,
    "variance_g" BIGINT,
    "variance_units" INTEGER,
    "variance_value" BIGINT,
    "within_norm" BOOLEAN,
    "explanation" TEXT,
    "counted_by" UUID,
    "counted_at" TIMESTAMPTZ(6),

    CONSTRAINT "stocktake_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."spoilage_logs" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "location_id" UUID NOT NULL,
    "stocktake_id" UUID,
    "status" "core"."DocumentStatus" NOT NULL DEFAULT 'DRAFT',
    "reason_code" TEXT NOT NULL,
    "note" TEXT,
    "total_value" BIGINT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submitted_at" TIMESTAMPTZ(6),
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "completed_by" UUID,
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by" UUID,
    "cancel_reason" TEXT,

    CONSTRAINT "spoilage_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."spoilage_lines" (
    "id" UUID NOT NULL,
    "spoilage_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "sku_id" UUID NOT NULL,
    "qty_g" BIGINT NOT NULL DEFAULT 0,
    "qty_units" INTEGER NOT NULL DEFAULT 0,
    "value_amount" BIGINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spoilage_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."internal_use_logs" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "location_id" UUID NOT NULL,
    "status" "core"."DocumentStatus" NOT NULL DEFAULT 'DRAFT',
    "purpose" TEXT NOT NULL,
    "recipient" TEXT,
    "note" TEXT,
    "total_value" BIGINT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submitted_at" TIMESTAMPTZ(6),
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "completed_by" UUID,
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by" UUID,
    "cancel_reason" TEXT,

    CONSTRAINT "internal_use_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."internal_use_lines" (
    "id" UUID NOT NULL,
    "internal_use_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "sku_id" UUID NOT NULL,
    "qty_g" BIGINT NOT NULL DEFAULT 0,
    "qty_units" INTEGER NOT NULL DEFAULT 0,
    "value_amount" BIGINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "internal_use_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "transfers_code_key" ON "core"."transfers"("code");

-- CreateIndex
CREATE INDEX "transfers_status_created_at_idx" ON "core"."transfers"("status", "created_at");

-- CreateIndex
CREATE INDEX "transfers_from_location_id_status_idx" ON "core"."transfers"("from_location_id", "status");

-- CreateIndex
CREATE INDEX "transfers_to_location_id_status_idx" ON "core"."transfers"("to_location_id", "status");

-- CreateIndex
CREATE INDEX "transfer_lines_batch_id_idx" ON "core"."transfer_lines"("batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "transfer_lines_transfer_id_line_no_key" ON "core"."transfer_lines"("transfer_id", "line_no");

-- CreateIndex
CREATE UNIQUE INDEX "transfer_lines_transfer_id_batch_id_key" ON "core"."transfer_lines"("transfer_id", "batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "stocktakes_code_key" ON "core"."stocktakes"("code");

-- CreateIndex
CREATE INDEX "stocktakes_status_created_at_idx" ON "core"."stocktakes"("status", "created_at");

-- CreateIndex
CREATE INDEX "stocktakes_location_id_status_idx" ON "core"."stocktakes"("location_id", "status");

-- CreateIndex
CREATE INDEX "stocktake_lines_batch_id_idx" ON "core"."stocktake_lines"("batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "stocktake_lines_stocktake_id_batch_id_key" ON "core"."stocktake_lines"("stocktake_id", "batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "spoilage_logs_code_key" ON "core"."spoilage_logs"("code");

-- CreateIndex
CREATE INDEX "spoilage_logs_status_created_at_idx" ON "core"."spoilage_logs"("status", "created_at");

-- CreateIndex
CREATE INDEX "spoilage_logs_location_id_status_idx" ON "core"."spoilage_logs"("location_id", "status");

-- CreateIndex
CREATE INDEX "spoilage_logs_stocktake_id_idx" ON "core"."spoilage_logs"("stocktake_id");

-- CreateIndex
CREATE INDEX "spoilage_lines_batch_id_idx" ON "core"."spoilage_lines"("batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "spoilage_lines_spoilage_id_batch_id_key" ON "core"."spoilage_lines"("spoilage_id", "batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "internal_use_logs_code_key" ON "core"."internal_use_logs"("code");

-- CreateIndex
CREATE INDEX "internal_use_logs_status_created_at_idx" ON "core"."internal_use_logs"("status", "created_at");

-- CreateIndex
CREATE INDEX "internal_use_logs_location_id_status_idx" ON "core"."internal_use_logs"("location_id", "status");

-- CreateIndex
CREATE INDEX "internal_use_lines_batch_id_idx" ON "core"."internal_use_lines"("batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "internal_use_lines_internal_use_id_batch_id_key" ON "core"."internal_use_lines"("internal_use_id", "batch_id");

-- AddForeignKey
ALTER TABLE "core"."transfers" ADD CONSTRAINT "transfers_from_location_id_fkey" FOREIGN KEY ("from_location_id") REFERENCES "core"."locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."transfers" ADD CONSTRAINT "transfers_to_location_id_fkey" FOREIGN KEY ("to_location_id") REFERENCES "core"."locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."transfers" ADD CONSTRAINT "transfers_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "core"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."transfer_lines" ADD CONSTRAINT "transfer_lines_transfer_id_fkey" FOREIGN KEY ("transfer_id") REFERENCES "core"."transfers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."transfer_lines" ADD CONSTRAINT "transfer_lines_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "core"."inventory_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."transfer_lines" ADD CONSTRAINT "transfer_lines_sku_id_fkey" FOREIGN KEY ("sku_id") REFERENCES "core"."skus"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."stocktakes" ADD CONSTRAINT "stocktakes_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "core"."locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."stocktakes" ADD CONSTRAINT "stocktakes_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "core"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."stocktake_lines" ADD CONSTRAINT "stocktake_lines_stocktake_id_fkey" FOREIGN KEY ("stocktake_id") REFERENCES "core"."stocktakes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."stocktake_lines" ADD CONSTRAINT "stocktake_lines_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "core"."inventory_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."stocktake_lines" ADD CONSTRAINT "stocktake_lines_sku_id_fkey" FOREIGN KEY ("sku_id") REFERENCES "core"."skus"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."spoilage_logs" ADD CONSTRAINT "spoilage_logs_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "core"."locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."spoilage_logs" ADD CONSTRAINT "spoilage_logs_stocktake_id_fkey" FOREIGN KEY ("stocktake_id") REFERENCES "core"."stocktakes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."spoilage_logs" ADD CONSTRAINT "spoilage_logs_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "core"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."spoilage_lines" ADD CONSTRAINT "spoilage_lines_spoilage_id_fkey" FOREIGN KEY ("spoilage_id") REFERENCES "core"."spoilage_logs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."spoilage_lines" ADD CONSTRAINT "spoilage_lines_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "core"."inventory_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."spoilage_lines" ADD CONSTRAINT "spoilage_lines_sku_id_fkey" FOREIGN KEY ("sku_id") REFERENCES "core"."skus"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."internal_use_logs" ADD CONSTRAINT "internal_use_logs_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "core"."locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."internal_use_logs" ADD CONSTRAINT "internal_use_logs_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "core"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."internal_use_lines" ADD CONSTRAINT "internal_use_lines_internal_use_id_fkey" FOREIGN KEY ("internal_use_id") REFERENCES "core"."internal_use_logs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."internal_use_lines" ADD CONSTRAINT "internal_use_lines_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "core"."inventory_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."internal_use_lines" ADD CONSTRAINT "internal_use_lines_sku_id_fkey" FOREIGN KEY ("sku_id") REFERENCES "core"."skus"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ═══════════════════════════════ SQL tay (ADR-020) — CP06 lát 1 ═══════════════════════════════
-- Sổ kho M06: điều chuyển, kiểm kê, hủy hàng, dùng nội bộ. Lõi sổ kho (stock_movements / stock_balances) đã có ở 0012.

-- ── 1. Ràng buộc dữ liệu ──
ALTER TABLE core.transfers
  ADD CONSTRAINT transfers_code CHECK (code ~ '^CK[0-9]{6}-[0-9]{1,6}$'),
  ADD CONSTRAINT transfers_locations CHECK (from_location_id <> to_location_id),
  ADD CONSTRAINT transfers_note CHECK (note IS NULL OR length(note) <= 2000),
  ADD CONSTRAINT transfers_lifecycle CHECK (
    (status IN ('DRAFT', 'PICKING')
       AND num_nonnulls(shipped_at, shipped_by, received_at, received_by, closed_at, cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'IN_TRANSIT' AND shipped_at IS NOT NULL AND shipped_by IS NOT NULL
       AND num_nonnulls(received_at, received_by, closed_at, cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'RECEIVED' AND shipped_at IS NOT NULL AND received_at IS NOT NULL AND received_by IS NOT NULL
       AND num_nonnulls(closed_at, cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'CLOSED' AND received_at IS NOT NULL AND closed_at IS NOT NULL
       AND num_nonnulls(cancelled_at, cancelled_by, cancel_reason) = 0)
    -- hủy được từ phiếu tạm / đang soạn / đang vận chuyển / đã nhận (Master — transfer.json) ⇒ có thể đã có mốc xuất, nhận
    OR (status = 'CANCELLED' AND cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL AND closed_at IS NULL
       AND (received_at IS NULL OR shipped_at IS NOT NULL) AND (received_at IS NULL) = (received_by IS NULL)
       AND (shipped_at IS NULL) = (shipped_by IS NULL)
       AND cancel_reason IS NOT NULL AND length(btrim(cancel_reason)) BETWEEN 3 AND 500));
ALTER TABLE core.transfer_lines
  ADD CONSTRAINT transfer_lines_line_no CHECK (line_no BETWEEN 1 AND 500),
  ADD CONSTRAINT transfer_lines_requested CHECK (requested_g >= 0 AND requested_units >= 0 AND (requested_g > 0 OR requested_units > 0)),
  ADD CONSTRAINT transfer_lines_shipped CHECK ((shipped_g IS NULL) = (shipped_units IS NULL) AND COALESCE(shipped_g, 0) >= 0 AND COALESCE(shipped_units, 0) >= 0),
  ADD CONSTRAINT transfer_lines_received CHECK ((received_g IS NULL) = (received_units IS NULL) AND COALESCE(received_g, 0) >= 0 AND COALESCE(received_units, 0) >= 0
    AND (received_g IS NULL OR shipped_g IS NOT NULL)),
  ADD CONSTRAINT transfer_lines_reason CHECK (variance_reason IS NULL OR length(variance_reason) <= 500);

-- chứng từ có duyệt (kiểm kê, hủy hàng, dùng nội bộ): trạng thái ⇒ mốc / người tương ứng; người duyệt ≠ người tạo (FR-INV-14)
ALTER TABLE core.stocktakes
  ADD CONSTRAINT stocktakes_code CHECK (code ~ '^KK[0-9]{6}-[0-9]{1,6}$'),
  ADD CONSTRAINT stocktakes_note CHECK (note IS NULL OR length(note) <= 2000),
  ADD CONSTRAINT stocktakes_variance_bp CHECK (variance_bp IS NULL OR variance_bp BETWEEN -1000000 AND 1000000),
  ADD CONSTRAINT stocktakes_approver CHECK (approved_by IS NULL OR approved_by <> created_by),
  ADD CONSTRAINT stocktakes_lifecycle CHECK (
    (status = 'DRAFT' AND num_nonnulls(submitted_at, approved_by, approved_at, completed_at, completed_by, cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'PENDING_APPROVAL' AND submitted_at IS NOT NULL
       AND num_nonnulls(approved_by, approved_at, completed_at, completed_by, cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'COMPLETED' AND completed_at IS NOT NULL AND completed_by IS NOT NULL
       AND num_nonnulls(cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'CANCELLED' AND completed_at IS NOT NULL AND cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL
       AND cancel_reason IS NOT NULL AND length(btrim(cancel_reason)) BETWEEN 3 AND 500));
ALTER TABLE core.stocktake_lines
  ADD CONSTRAINT stocktake_lines_counted CHECK ((counted_g IS NULL) = (counted_units IS NULL) AND COALESCE(counted_g, 0) >= 0 AND COALESCE(counted_units, 0) >= 0),
  ADD CONSTRAINT stocktake_lines_spoiled CHECK (spoiled_g >= 0 AND spoiled_units >= 0),
  ADD CONSTRAINT stocktake_lines_explanation CHECK (explanation IS NULL OR length(explanation) <= 1000),
  ADD CONSTRAINT stocktake_lines_counted_by CHECK ((counted_g IS NULL) = (counted_at IS NULL) AND (counted_g IS NULL) = (counted_by IS NULL));

ALTER TABLE core.spoilage_logs
  ADD CONSTRAINT spoilage_logs_code CHECK (code ~ '^HH[0-9]{6}-[0-9]{1,6}$'),
  ADD CONSTRAINT spoilage_logs_reason CHECK (reason_code ~ '^[A-Z][A-Z_]{1,31}$'),
  ADD CONSTRAINT spoilage_logs_note CHECK (note IS NULL OR length(note) <= 2000),
  ADD CONSTRAINT spoilage_logs_value CHECK (total_value IS NULL OR total_value >= 0),
  ADD CONSTRAINT spoilage_logs_approver CHECK (approved_by IS NULL OR approved_by <> created_by),
  ADD CONSTRAINT spoilage_logs_lifecycle CHECK (
    (status = 'DRAFT' AND num_nonnulls(submitted_at, approved_by, approved_at, completed_at, completed_by, cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'PENDING_APPROVAL' AND submitted_at IS NOT NULL
       AND num_nonnulls(approved_by, approved_at, completed_at, completed_by, cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'COMPLETED' AND completed_at IS NOT NULL AND completed_by IS NOT NULL
       AND num_nonnulls(cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'CANCELLED' AND completed_at IS NOT NULL AND cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL
       AND cancel_reason IS NOT NULL AND length(btrim(cancel_reason)) BETWEEN 3 AND 500));
ALTER TABLE core.spoilage_lines
  ADD CONSTRAINT spoilage_lines_qty CHECK (qty_g >= 0 AND qty_units >= 0 AND (qty_g > 0 OR qty_units > 0)),
  ADD CONSTRAINT spoilage_lines_value CHECK (value_amount IS NULL OR value_amount >= 0);

ALTER TABLE core.internal_use_logs
  ADD CONSTRAINT internal_use_logs_code CHECK (code ~ '^XD[0-9]{6}-[0-9]{1,6}$'),
  ADD CONSTRAINT internal_use_logs_purpose CHECK (length(btrim(purpose)) BETWEEN 1 AND 200),
  ADD CONSTRAINT internal_use_logs_recipient CHECK (recipient IS NULL OR length(btrim(recipient)) BETWEEN 1 AND 200),
  ADD CONSTRAINT internal_use_logs_note CHECK (note IS NULL OR length(note) <= 2000),
  ADD CONSTRAINT internal_use_logs_value CHECK (total_value IS NULL OR total_value >= 0),
  ADD CONSTRAINT internal_use_logs_approver CHECK (approved_by IS NULL OR approved_by <> created_by),
  ADD CONSTRAINT internal_use_logs_lifecycle CHECK (
    (status = 'DRAFT' AND num_nonnulls(submitted_at, approved_by, approved_at, completed_at, completed_by, cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'PENDING_APPROVAL' AND submitted_at IS NOT NULL
       AND num_nonnulls(approved_by, approved_at, completed_at, completed_by, cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'COMPLETED' AND completed_at IS NOT NULL AND completed_by IS NOT NULL
       AND num_nonnulls(cancelled_at, cancelled_by, cancel_reason) = 0)
    OR (status = 'CANCELLED' AND completed_at IS NOT NULL AND cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL
       AND cancel_reason IS NOT NULL AND length(btrim(cancel_reason)) BETWEEN 3 AND 500));
ALTER TABLE core.internal_use_lines
  ADD CONSTRAINT internal_use_lines_qty CHECK (qty_g >= 0 AND qty_units >= 0 AND (qty_g > 0 OR qty_units > 0)),
  ADD CONSTRAINT internal_use_lines_value CHECK (value_amount IS NULL OR value_amount >= 0);

-- ── 2. Điều chuyển: máy trạng thái (transfer.json) + dòng theo giai đoạn ──
CREATE OR REPLACE FUNCTION core.transfer_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'transfers: chỉ xóa được phiếu tạm' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'transfers: phiếu mới phải là phiếu tạm' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('CLOSED', 'CANCELLED') THEN
    RAISE EXCEPTION 'transfers: phiếu đã đóng / đã hủy không sửa được' USING ERRCODE = '23514';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'DRAFT' AND NEW.status IN ('PICKING', 'CANCELLED'))
    OR (OLD.status = 'PICKING' AND NEW.status IN ('IN_TRANSIT', 'CANCELLED'))
    OR (OLD.status = 'IN_TRANSIT' AND NEW.status IN ('RECEIVED', 'CANCELLED'))
    OR (OLD.status = 'RECEIVED' AND NEW.status IN ('CLOSED', 'CANCELLED'))) THEN
    RAISE EXCEPTION 'transfers: chuyển trạng thái % → % không hợp lệ', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  -- nơi xuất / nơi nhận chỉ đổi khi còn phiếu tạm
  IF OLD.status <> 'DRAFT' AND (NEW.from_location_id <> OLD.from_location_id OR NEW.to_location_id <> OLD.to_location_id) THEN
    RAISE EXCEPTION 'transfers: không đổi nơi xuất / nơi nhận sau phiếu tạm' USING ERRCODE = '23514';
  END IF;
  -- người thực hiện chỉ ghi đúng lúc chuyển sang bước tương ứng (mốc thời gian: app_rw không có quyền cột — chỉ trigger đặt)
  IF NEW.shipped_by IS DISTINCT FROM OLD.shipped_by AND NOT (NEW.status = 'IN_TRANSIT' AND OLD.status <> 'IN_TRANSIT') THEN
    RAISE EXCEPTION 'transfers: người xuất chỉ ghi lúc xuất hàng' USING ERRCODE = '23514';
  END IF;
  IF NEW.received_by IS DISTINCT FROM OLD.received_by AND NOT (NEW.status = 'RECEIVED' AND OLD.status <> 'RECEIVED') THEN
    RAISE EXCEPTION 'transfers: người nhận chỉ ghi lúc nhận hàng' USING ERRCODE = '23514';
  END IF;
  IF (NEW.cancelled_by IS DISTINCT FROM OLD.cancelled_by OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason)
     AND NOT (NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED') THEN
    RAISE EXCEPTION 'transfers: thông tin hủy chỉ ghi lúc hủy' USING ERRCODE = '23514';
  END IF;
  -- mốc do server đặt
  IF NEW.status = 'IN_TRANSIT' AND OLD.status <> 'IN_TRANSIT' THEN NEW.shipped_at := now(); END IF;
  IF NEW.status = 'RECEIVED' AND OLD.status <> 'RECEIVED' THEN NEW.received_at := now(); END IF;
  IF NEW.status = 'CLOSED' AND OLD.status <> 'CLOSED' THEN NEW.closed_at := now(); END IF;
  IF NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED' THEN NEW.cancelled_at := now(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER transfer_guard BEFORE INSERT OR UPDATE OR DELETE ON core.transfers
  FOR EACH ROW EXECUTE FUNCTION core.transfer_guard();

-- Dòng: thêm / xóa / sửa lượng yêu cầu + lượng xuất khi phiếu tạm / đang soạn; khi đang vận chuyển chỉ ghi lượng nhận + lý do
-- lệch; mặt hàng = mặt hàng của lô; không chuyển dòng sang phiếu / lô khác.
CREATE OR REPLACE FUNCTION core.transfer_line_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE st core."TransferStatus"; b_sku uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT status INTO st FROM core.transfers WHERE id = OLD.transfer_id;
    IF st IS NULL OR st IN ('DRAFT', 'PICKING') THEN RETURN OLD; END IF;  -- NULL: xóa dây chuyền phiếu tạm
    RAISE EXCEPTION 'transfer_lines: chỉ xóa dòng khi phiếu tạm / đang soạn' USING ERRCODE = '23514';
  END IF;
  SELECT status INTO st FROM core.transfers WHERE id = NEW.transfer_id;
  SELECT sku_id INTO b_sku FROM core.inventory_batches WHERE id = NEW.batch_id;
  IF b_sku IS DISTINCT FROM NEW.sku_id THEN
    RAISE EXCEPTION 'transfer_lines: mặt hàng không khớp lô' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF st NOT IN ('DRAFT', 'PICKING') THEN
      RAISE EXCEPTION 'transfer_lines: chỉ thêm dòng khi phiếu tạm / đang soạn' USING ERRCODE = '23514';
    END IF;
    IF NEW.received_g IS NOT NULL THEN
      RAISE EXCEPTION 'transfer_lines: chưa nhận hàng' USING ERRCODE = '23514';
    END IF;
    NEW.created_at := now();
    RETURN NEW;
  END IF;
  IF NEW.transfer_id <> OLD.transfer_id OR NEW.batch_id <> OLD.batch_id OR NEW.sku_id <> OLD.sku_id THEN
    RAISE EXCEPTION 'transfer_lines: không đổi phiếu / lô / mặt hàng của dòng' USING ERRCODE = '23514';
  END IF;
  IF st IN ('DRAFT', 'PICKING') THEN
    IF NEW.received_g IS NOT NULL OR NEW.variance_reason IS NOT NULL THEN
      RAISE EXCEPTION 'transfer_lines: chưa tới bước nhận hàng' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF st = 'IN_TRANSIT' THEN
    IF NEW.requested_g <> OLD.requested_g OR NEW.requested_units <> OLD.requested_units
       OR NEW.shipped_g IS DISTINCT FROM OLD.shipped_g OR NEW.shipped_units IS DISTINCT FROM OLD.shipped_units
       OR NEW.line_no <> OLD.line_no THEN
      RAISE EXCEPTION 'transfer_lines: hàng đã xuất — chỉ ghi lượng nhận' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'transfer_lines: phiếu không còn sửa được' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER transfer_line_guard BEFORE INSERT OR UPDATE OR DELETE ON core.transfer_lines
  FOR EACH ROW EXECUTE FUNCTION core.transfer_line_guard();

-- ── 3. Chứng từ có duyệt (kiểm kê, hủy hàng, dùng nội bộ) ──
-- DRAFT (sửa / xóa được) ⇒ PENDING_APPROVAL (khóa nội dung; duyệt ⇒ COMPLETED, trả lại ⇒ DRAFT) hoặc DRAFT ⇒ COMPLETED
-- (trong hạn mức) ⇒ CANCELLED (bút toán đảo). Ngoài phiếu tạm chỉ cột trạng thái / duyệt / hoàn thành / hủy / tổng được đổi.
CREATE OR REPLACE FUNCTION core.approval_document_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE
  workflow text[] := ARRAY['status', 'version', 'updated_at', 'submitted_at', 'approved_by', 'approved_at', 'completed_at',
                           'completed_by', 'cancelled_at', 'cancelled_by', 'cancel_reason', 'variance_value', 'variance_bp',
                           'total_value'];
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
  IF OLD.status = 'CANCELLED' THEN
    RAISE EXCEPTION '%: chứng từ đã hủy không sửa được', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'DRAFT' AND NEW.status IN ('PENDING_APPROVAL', 'COMPLETED'))
    OR (OLD.status = 'PENDING_APPROVAL' AND NEW.status IN ('COMPLETED', 'DRAFT'))
    OR (OLD.status = 'COMPLETED' AND NEW.status = 'CANCELLED')) THEN
    RAISE EXCEPTION '%: chuyển trạng thái % → % không hợp lệ', TG_TABLE_NAME, OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  IF OLD.status <> 'DRAFT' AND (to_jsonb(NEW) - workflow) <> (to_jsonb(OLD) - workflow) THEN
    RAISE EXCEPTION '%: chứng từ đã gửi duyệt / hoàn thành không sửa nội dung được', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  -- phiếu đã gửi duyệt chỉ hoàn thành khi có người duyệt (FR-INV-14, T22)
  IF OLD.status = 'PENDING_APPROVAL' AND NEW.status = 'COMPLETED' AND NEW.approved_by IS NULL THEN
    RAISE EXCEPTION '%: phiếu chờ duyệt phải có người duyệt', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  -- người duyệt / hoàn thành chỉ ghi lúc chuyển sang hoàn thành; thông tin hủy chỉ ghi lúc hủy
  IF (NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.completed_by IS DISTINCT FROM OLD.completed_by)
     AND NOT (NEW.status = 'COMPLETED' AND OLD.status <> 'COMPLETED') THEN
    RAISE EXCEPTION '%: người duyệt / hoàn thành chỉ ghi lúc hoàn thành', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  IF (NEW.cancelled_by IS DISTINCT FROM OLD.cancelled_by OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason)
     AND NOT (NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED') THEN
    RAISE EXCEPTION '%: thông tin hủy chỉ ghi lúc hủy', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  -- tổng (giá trị lệch / tỷ lệ lệch / tổng giá trị — căn cứ hạn mức duyệt): chỉ ghi khi còn phiếu tạm (kể cả cùng lệnh gửi duyệt / hoàn thành thẳng) — người duyệt ký đúng con số đã so hạn mức
  IF OLD.status <> 'DRAFT'
     AND (to_jsonb(NEW) -> 'variance_value' IS DISTINCT FROM to_jsonb(OLD) -> 'variance_value'
       OR to_jsonb(NEW) -> 'variance_bp' IS DISTINCT FROM to_jsonb(OLD) -> 'variance_bp'
       OR to_jsonb(NEW) -> 'total_value' IS DISTINCT FROM to_jsonb(OLD) -> 'total_value') THEN
    RAISE EXCEPTION '%: tổng của chứng từ đã gửi duyệt / hoàn thành không sửa được', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  -- mốc do server đặt
  IF NEW.status = 'PENDING_APPROVAL' AND OLD.status <> 'PENDING_APPROVAL' THEN NEW.submitted_at := now(); END IF;
  IF NEW.status = 'DRAFT' AND OLD.status = 'PENDING_APPROVAL' THEN NEW.submitted_at := NULL; END IF;
  IF NEW.approved_by IS NOT NULL AND OLD.approved_by IS NULL THEN NEW.approved_at := now(); END IF;
  IF NEW.status = 'COMPLETED' AND OLD.status <> 'COMPLETED' THEN NEW.completed_at := now(); END IF;
  IF NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED' THEN NEW.cancelled_at := now(); END IF;
  RETURN NEW;
END $$;

-- dòng của chứng từ có duyệt: chỉ khi phiếu tạm; mặt hàng = mặt hàng của lô; không chuyển dòng sang phiếu / lô khác
CREATE OR REPLACE FUNCTION core.approval_line_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE st core."DocumentStatus"; parent uuid; b_sku uuid;
BEGIN
  -- MỌI truy cập NEW.x / OLD.x nằm trong nhánh của đúng bảng (bài học CP05 lát 1)
  IF TG_TABLE_NAME = 'stocktake_lines' THEN
    IF TG_OP = 'DELETE' THEN parent := OLD.stocktake_id; ELSE parent := NEW.stocktake_id; END IF;
    SELECT status INTO st FROM core.stocktakes WHERE id = parent;
    IF TG_OP = 'UPDATE' THEN
      IF NEW.stocktake_id <> OLD.stocktake_id THEN
        RAISE EXCEPTION 'stocktake_lines: không chuyển dòng sang phiếu khác' USING ERRCODE = '23514';
      END IF;
    END IF;
    -- mốc đếm do server đặt: đổi số đếm / người đếm / tồn sổ chụp ⇒ mốc mới; xóa số đếm ⇒ xóa mốc
    IF TG_OP = 'INSERT' THEN
      NEW.counted_at := CASE WHEN NEW.counted_g IS NULL THEN NULL ELSE now() END;
    ELSIF TG_OP = 'UPDATE' THEN
      IF NEW.counted_g IS NULL THEN
        NEW.counted_at := NULL;
      ELSIF NEW.counted_g IS DISTINCT FROM OLD.counted_g OR NEW.counted_units IS DISTINCT FROM OLD.counted_units
         OR NEW.counted_by IS DISTINCT FROM OLD.counted_by
         OR NEW.book_g IS DISTINCT FROM OLD.book_g OR NEW.book_units IS DISTINCT FROM OLD.book_units THEN
        -- đếm lại (người khác, hoặc tồn sổ chụp lại đã đổi) ⇒ mốc mới, kể cả khi số đếm trùng số cũ
        NEW.counted_at := now();
      ELSE
        NEW.counted_at := OLD.counted_at;
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'spoilage_lines' THEN
    IF TG_OP = 'DELETE' THEN parent := OLD.spoilage_id; ELSE parent := NEW.spoilage_id; END IF;
    SELECT status INTO st FROM core.spoilage_logs WHERE id = parent;
    IF TG_OP = 'UPDATE' THEN
      IF NEW.spoilage_id <> OLD.spoilage_id THEN
        RAISE EXCEPTION 'spoilage_lines: không chuyển dòng sang phiếu khác' USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSE
    IF TG_OP = 'DELETE' THEN parent := OLD.internal_use_id; ELSE parent := NEW.internal_use_id; END IF;
    SELECT status INTO st FROM core.internal_use_logs WHERE id = parent;
    IF TG_OP = 'UPDATE' THEN
      IF NEW.internal_use_id <> OLD.internal_use_id THEN
        RAISE EXCEPTION 'internal_use_lines: không chuyển dòng sang phiếu khác' USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  IF st IS NULL AND TG_OP = 'DELETE' THEN RETURN OLD; END IF;  -- xóa dây chuyền phiếu tạm
  IF st IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION '%: chứng từ không còn là phiếu tạm', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.batch_id <> OLD.batch_id OR NEW.sku_id <> OLD.sku_id THEN
      RAISE EXCEPTION '%: không đổi lô / mặt hàng của dòng', TG_TABLE_NAME USING ERRCODE = '23514';
    END IF;
  END IF;
  SELECT sku_id INTO b_sku FROM core.inventory_batches WHERE id = NEW.batch_id;
  IF b_sku IS DISTINCT FROM NEW.sku_id THEN
    RAISE EXCEPTION '%: mặt hàng không khớp lô', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['core.stocktakes', 'core.spoilage_logs', 'core.internal_use_logs'] LOOP
    EXECUTE format('CREATE TRIGGER approval_document_guard BEFORE INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION core.approval_document_guard()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['core.stocktake_lines', 'core.spoilage_lines', 'core.internal_use_lines'] LOOP
    EXECUTE format('CREATE TRIGGER approval_line_guard BEFORE INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION core.approval_line_guard()', t);
  END LOOP;
END $$;

-- phiếu hủy sinh từ kiểm kê (T30): cùng vị trí với phiếu kiểm
CREATE OR REPLACE FUNCTION core.spoilage_stocktake_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE loc uuid;
BEGIN
  IF NEW.stocktake_id IS NOT NULL THEN
    SELECT location_id INTO loc FROM core.stocktakes WHERE id = NEW.stocktake_id;
    IF loc IS DISTINCT FROM NEW.location_id THEN
      RAISE EXCEPTION 'spoilage_logs: phiếu hủy phải cùng vị trí với phiếu kiểm' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.stocktake_id IS DISTINCT FROM OLD.stocktake_id
       AND NOT (NEW.stocktake_id IS NULL AND NOT EXISTS (SELECT 1 FROM core.stocktakes WHERE id = OLD.stocktake_id)) THEN
      RAISE EXCEPTION 'spoilage_logs: không đổi phiếu kiểm liên kết' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER spoilage_stocktake_guard BEFORE INSERT OR UPDATE ON core.spoilage_logs
  FOR EACH ROW EXECUTE FUNCTION core.spoilage_stocktake_guard();

-- bốn mắt kiểm kê: người duyệt không được là người đã đếm bất kỳ dòng nào (≠ người tạo đã có CHECK stocktakes_approver)
CREATE OR REPLACE FUNCTION core.stocktake_four_eyes() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.approved_by IS NOT NULL AND NEW.approved_by IS DISTINCT FROM OLD.approved_by
     AND EXISTS (SELECT 1 FROM core.stocktake_lines WHERE stocktake_id = NEW.id AND counted_by = NEW.approved_by) THEN
    RAISE EXCEPTION 'stocktakes: người duyệt không được là người đã đếm' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stocktake_four_eyes BEFORE UPDATE ON core.stocktakes
  FOR EACH ROW EXECUTE FUNCTION core.stocktake_four_eyes();

-- ── 4. Ảnh chứng từ: thêm chủ mới (hủy hàng — bằng chứng bắt buộc §5.9; điều chuyển — ảnh chênh lệch; kiểm kê) ──
ALTER TABLE core.file_links DROP CONSTRAINT file_links_owner;
ALTER TABLE core.file_links
  ADD CONSTRAINT file_links_owner CHECK (owner_type IN ('goods_receipt', 'goods_receipt_line', 'supplier_return',
                                                         'transfer', 'transfer_line', 'stocktake', 'stocktake_line',
                                                         'spoilage_log', 'spoilage_line', 'internal_use_log'));
CREATE OR REPLACE FUNCTION core.file_links_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE st text; o_type text; o_id uuid; editable boolean; closed boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'file_links: liên kết không sửa được' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN o_type := OLD.owner_type; o_id := OLD.owner_id; ELSE o_type := NEW.owner_type; o_id := NEW.owner_id; END IF;
  IF o_type = 'goods_receipt' THEN
    SELECT status::text INTO st FROM core.goods_receipts WHERE id = o_id;
  ELSIF o_type = 'goods_receipt_line' THEN
    SELECT r.status::text INTO st FROM core.goods_receipt_lines l JOIN core.goods_receipts r ON r.id = l.receipt_id WHERE l.id = o_id;
  ELSIF o_type = 'supplier_return' THEN
    SELECT status::text INTO st FROM core.supplier_returns WHERE id = o_id;
  ELSIF o_type = 'transfer' THEN
    SELECT status::text INTO st FROM core.transfers WHERE id = o_id;
  ELSIF o_type = 'transfer_line' THEN
    SELECT t.status::text INTO st FROM core.transfer_lines l JOIN core.transfers t ON t.id = l.transfer_id WHERE l.id = o_id;
  ELSIF o_type = 'stocktake_line' THEN
    SELECT k.status::text INTO st FROM core.stocktake_lines l JOIN core.stocktakes k ON k.id = l.stocktake_id WHERE l.id = o_id;
  ELSIF o_type = 'spoilage_line' THEN
    SELECT h.status::text INTO st FROM core.spoilage_lines l JOIN core.spoilage_logs h ON h.id = l.spoilage_id WHERE l.id = o_id;
  ELSIF o_type = 'stocktake' THEN
    SELECT status::text INTO st FROM core.stocktakes WHERE id = o_id;
  ELSIF o_type = 'spoilage_log' THEN
    SELECT status::text INTO st FROM core.spoilage_logs WHERE id = o_id;
  ELSIF o_type = 'internal_use_log' THEN
    SELECT status::text INTO st FROM core.internal_use_logs WHERE id = o_id;
  END IF;
  -- gỡ ảnh: chỉ khi chứng từ còn sửa được (điều chuyển: tới khi nhận xong); thêm ảnh: chứng từ tồn tại và chưa hủy / đóng
  editable := st IN ('DRAFT', 'PICKING', 'IN_TRANSIT');
  closed := st IN ('CANCELLED', 'CLOSED');
  IF TG_OP = 'INSERT' THEN
    IF st IS NULL OR closed THEN
      RAISE EXCEPTION 'file_links: chứng từ không tồn tại hoặc đã hủy' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF st IS NOT NULL AND NOT editable THEN
    RAISE EXCEPTION 'file_links: chứng từ đã hoàn thành / hủy không gỡ ảnh được' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END $$;

-- ── 5. Đối soát sổ kho: tổng phát sinh = số dư (lệnh nghiệm thu module kho — REGRESSION.md) ──
-- Trả các cặp (vị trí, lô) lệch; rỗng = khớp. Chỉ đọc; không SECURITY DEFINER (app_rw đọc được cả hai bảng).
CREATE OR REPLACE FUNCTION core.stock_reconcile()
  RETURNS TABLE (location_id uuid, batch_id uuid, balance_g bigint, movement_g bigint, balance_units bigint, movement_units bigint)
  LANGUAGE sql STABLE SET search_path = pg_catalog
AS $$
  WITH m AS (
    SELECT location_id, batch_id, sum(qty_g)::bigint AS g, sum(qty_units)::bigint AS u
    FROM core.stock_movements GROUP BY location_id, batch_id
  ), b AS (
    SELECT location_id, batch_id, on_hand_g AS g, on_hand_units::bigint AS u FROM core.stock_balances
  )
  SELECT COALESCE(b.location_id, m.location_id), COALESCE(b.batch_id, m.batch_id),
         COALESCE(b.g, 0), COALESCE(m.g, 0), COALESCE(b.u, 0), COALESCE(m.u, 0)
  FROM b FULL JOIN m ON m.location_id = b.location_id AND m.batch_id = b.batch_id
  WHERE COALESCE(b.g, 0) <> COALESCE(m.g, 0) OR COALESCE(b.u, 0) <> COALESCE(m.u, 0)
$$;
GRANT EXECUTE ON FUNCTION core.stock_reconcile() TO app_rw;

-- ── 6. Thời điểm do server đặt ──
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['core.transfers', 'core.stocktakes', 'core.spoilage_logs', 'core.spoilage_lines',
                           'core.internal_use_logs', 'core.internal_use_lines'] LOOP
    EXECUTE format('CREATE TRIGGER set_created BEFORE INSERT ON %s FOR EACH ROW EXECUTE FUNCTION core.set_created_now()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['core.transfers', 'core.stocktakes', 'core.spoilage_logs', 'core.internal_use_logs'] LOOP
    EXECUTE format('CREATE TRIGGER touch_updated BEFORE UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at()', t);
  END LOOP;
END $$;

-- ── 7. Quyền (ADR-011): thu UPDATE / DELETE / TRUNCATE mặc định, mở theo cột ──
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['core.transfers', 'core.transfer_lines', 'core.stocktakes', 'core.stocktake_lines',
                           'core.spoilage_logs', 'core.spoilage_lines', 'core.internal_use_logs', 'core.internal_use_lines'] LOOP
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %s FROM app_rw', t);
  END LOOP;
END $$;
GRANT UPDATE (from_location_id, to_location_id, note, expected_at, status, version, updated_at, shipped_by, received_by,
              cancelled_by, cancel_reason) ON core.transfers TO app_rw;
GRANT DELETE ON core.transfers TO app_rw;
GRANT UPDATE (line_no, requested_g, requested_units, shipped_g, shipped_units, received_g, received_units, variance_reason)
  ON core.transfer_lines TO app_rw;
GRANT DELETE ON core.transfer_lines TO app_rw;
GRANT UPDATE (note, blind, variance_value, variance_bp, status, version, updated_at, approved_by, completed_by, cancelled_by,
              cancel_reason) ON core.stocktakes TO app_rw;
GRANT DELETE ON core.stocktakes TO app_rw;
GRANT UPDATE (book_g, book_units, counted_g, counted_units, spoiled_g, spoiled_units, variance_g, variance_units,
              variance_value, within_norm, explanation, counted_by) ON core.stocktake_lines TO app_rw;
GRANT DELETE ON core.stocktake_lines TO app_rw;
GRANT UPDATE (reason_code, note, total_value, status, version, updated_at, approved_by, completed_by, cancelled_by,
              cancel_reason) ON core.spoilage_logs TO app_rw;
GRANT DELETE ON core.spoilage_logs TO app_rw;
GRANT UPDATE (qty_g, qty_units, value_amount) ON core.spoilage_lines TO app_rw;
GRANT DELETE ON core.spoilage_lines TO app_rw;
GRANT UPDATE (purpose, recipient, note, total_value, status, version, updated_at, approved_by, completed_by, cancelled_by,
              cancel_reason) ON core.internal_use_logs TO app_rw;
GRANT DELETE ON core.internal_use_logs TO app_rw;
GRANT UPDATE (qty_g, qty_units, value_amount) ON core.internal_use_lines TO app_rw;
GRANT DELETE ON core.internal_use_lines TO app_rw;
