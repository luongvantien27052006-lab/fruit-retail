-- CP16 lát 1: bán sỉ & công nợ khách sỉ (M16) — khách sỉ, bảng giá sỉ, đơn sỉ + dòng + lô soạn, sổ công nợ chỉ thêm, phân bổ thu
-- CreateEnum
CREATE TYPE "core"."WholesaleOrderStatus" AS ENUM ('DRAFT', 'CONFIRMED', 'PICKING', 'READY', 'DELIVERING', 'DELIVERED', 'PARTIALLY_PAID', 'PAID', 'CANCELLED');

-- CreateEnum
CREATE TYPE "core"."ReceivableEntryType" AS ENUM ('OPENING', 'INVOICE', 'PAYMENT', 'REFUND', 'ADJUSTMENT', 'REVERSAL');

-- CreateEnum
CREATE TYPE "core"."ReceivablePaymentMethod" AS ENUM ('CASH', 'BANK_TRANSFER', 'OTHER');

-- CreateEnum
CREATE TYPE "core"."WholesaleDeliveryMethod" AS ENUM ('SELF_PICKUP', 'INTERNAL_SHIPPER', 'OTHER');

-- CreateTable
CREATE TABLE "core"."wholesale_price_lists" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "note" TEXT,
    "valid_from" DATE NOT NULL,
    "valid_to" DATE,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archived_at" TIMESTAMPTZ(6),

    CONSTRAINT "wholesale_price_lists_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."wholesale_price_items" (
    "id" UUID NOT NULL,
    "price_list_id" UUID NOT NULL,
    "sku_id" UUID NOT NULL,
    "price_per_kg" BIGINT,
    "price_per_unit" BIGINT,
    "min_qty_g" BIGINT NOT NULL DEFAULT 0,
    "min_units" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wholesale_price_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."wholesale_customers" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contact_name" TEXT,
    "phone_enc" BYTEA,
    "phone_hash" BYTEA,
    "address_enc" BYTEA,
    "tax_code" TEXT,
    "price_list_id" UUID,
    "credit_limit" BIGINT,
    "payment_terms_days" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "balance_amount" BIGINT NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archived_at" TIMESTAMPTZ(6),

    CONSTRAINT "wholesale_customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."wholesale_orders" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "customer_id" UUID NOT NULL,
    "location_id" UUID NOT NULL,
    "status" "core"."WholesaleOrderStatus" NOT NULL DEFAULT 'DRAFT',
    "delivery_date" DATE,
    "delivery_window" TEXT,
    "delivery_address_enc" BYTEA,
    "recipient_name" TEXT,
    "recipient_phone_enc" BYTEA,
    "discount_bps" INTEGER,
    "discount_amount" BIGINT,
    "shipping_fee" BIGINT NOT NULL DEFAULT 0,
    "packing_fee" BIGINT NOT NULL DEFAULT 0,
    "estimated_total" BIGINT,
    "actual_subtotal" BIGINT,
    "actual_total" BIGINT,
    "paid_amount" BIGINT NOT NULL DEFAULT 0,
    "due_date" DATE,
    "credit_override_by" UUID,
    "credit_override_reason" TEXT,
    "delivery_method" "core"."WholesaleDeliveryMethod",
    "delivery_party" TEXT,
    "note" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_at" TIMESTAMPTZ(6),
    "confirmed_by" UUID,
    "picking_at" TIMESTAMPTZ(6),
    "picking_by" UUID,
    "ready_at" TIMESTAMPTZ(6),
    "ready_by" UUID,
    "dispatched_at" TIMESTAMPTZ(6),
    "dispatched_by" UUID,
    "delivered_at" TIMESTAMPTZ(6),
    "delivered_by" UUID,
    "paid_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by" UUID,
    "cancel_reason" TEXT,

    CONSTRAINT "wholesale_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."wholesale_order_lines" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "sku_id" UUID NOT NULL,
    "sku_unit_id" UUID,
    "unit_qty" INTEGER,
    "ordered_g" BIGINT NOT NULL DEFAULT 0,
    "ordered_units" INTEGER NOT NULL DEFAULT 0,
    "price_per_kg" BIGINT,
    "price_per_unit" BIGINT,
    "list_price" BIGINT,
    "spec_note" TEXT,
    "actual_g" BIGINT,
    "actual_units" INTEGER,
    "amount" BIGINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wholesale_order_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."wholesale_order_picks" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "line_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "qty_g" BIGINT NOT NULL DEFAULT 0,
    "qty_units" INTEGER NOT NULL DEFAULT 0,
    "weighed_by" UUID NOT NULL,
    "weighed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wholesale_order_picks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."wholesale_receivables" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "entry_type" "core"."ReceivableEntryType" NOT NULL,
    "amount" BIGINT NOT NULL,
    "order_id" UUID,
    "method" "core"."ReceivablePaymentMethod",
    "reference" TEXT,
    "note" TEXT,
    "reversal_of_id" UUID,
    "occurred_on" DATE NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wholesale_receivables_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "core"."wholesale_payment_allocations" (
    "payment_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "amount" BIGINT NOT NULL,

    CONSTRAINT "wholesale_payment_allocations_pkey" PRIMARY KEY ("payment_id","order_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "wholesale_price_lists_code_key" ON "core"."wholesale_price_lists"("code");

-- CreateIndex
CREATE INDEX "wholesale_price_items_sku_id_idx" ON "core"."wholesale_price_items"("sku_id");

-- CreateIndex
CREATE UNIQUE INDEX "wholesale_price_items_price_list_id_sku_id_key" ON "core"."wholesale_price_items"("price_list_id", "sku_id");

-- CreateIndex
CREATE UNIQUE INDEX "wholesale_customers_code_key" ON "core"."wholesale_customers"("code");

-- CreateIndex
CREATE INDEX "wholesale_customers_phone_hash_idx" ON "core"."wholesale_customers"("phone_hash");

-- CreateIndex
CREATE INDEX "wholesale_customers_price_list_id_idx" ON "core"."wholesale_customers"("price_list_id");

-- CreateIndex
CREATE UNIQUE INDEX "wholesale_orders_code_key" ON "core"."wholesale_orders"("code");

-- CreateIndex
CREATE INDEX "wholesale_orders_status_created_at_idx" ON "core"."wholesale_orders"("status", "created_at");

-- CreateIndex
CREATE INDEX "wholesale_orders_customer_id_status_idx" ON "core"."wholesale_orders"("customer_id", "status");

-- CreateIndex
CREATE INDEX "wholesale_orders_location_id_status_idx" ON "core"."wholesale_orders"("location_id", "status");

-- CreateIndex
CREATE INDEX "wholesale_order_lines_sku_id_idx" ON "core"."wholesale_order_lines"("sku_id");

-- CreateIndex
CREATE UNIQUE INDEX "wholesale_order_lines_order_id_line_no_key" ON "core"."wholesale_order_lines"("order_id", "line_no");

-- CreateIndex
CREATE INDEX "wholesale_order_picks_order_id_idx" ON "core"."wholesale_order_picks"("order_id");

-- CreateIndex
CREATE INDEX "wholesale_order_picks_batch_id_idx" ON "core"."wholesale_order_picks"("batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "wholesale_order_picks_line_id_batch_id_key" ON "core"."wholesale_order_picks"("line_id", "batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "wholesale_receivables_reversal_of_id_key" ON "core"."wholesale_receivables"("reversal_of_id");

-- CreateIndex
CREATE INDEX "wholesale_receivables_customer_id_occurred_on_idx" ON "core"."wholesale_receivables"("customer_id", "occurred_on");

-- CreateIndex
CREATE INDEX "wholesale_receivables_order_id_idx" ON "core"."wholesale_receivables"("order_id");

-- CreateIndex
CREATE INDEX "wholesale_payment_allocations_order_id_idx" ON "core"."wholesale_payment_allocations"("order_id");

-- AddForeignKey
ALTER TABLE "core"."wholesale_price_items" ADD CONSTRAINT "wholesale_price_items_price_list_id_fkey" FOREIGN KEY ("price_list_id") REFERENCES "core"."wholesale_price_lists"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_price_items" ADD CONSTRAINT "wholesale_price_items_sku_id_fkey" FOREIGN KEY ("sku_id") REFERENCES "core"."skus"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_customers" ADD CONSTRAINT "wholesale_customers_price_list_id_fkey" FOREIGN KEY ("price_list_id") REFERENCES "core"."wholesale_price_lists"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_orders" ADD CONSTRAINT "wholesale_orders_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "core"."wholesale_customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_orders" ADD CONSTRAINT "wholesale_orders_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "core"."locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_order_lines" ADD CONSTRAINT "wholesale_order_lines_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "core"."wholesale_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_order_lines" ADD CONSTRAINT "wholesale_order_lines_sku_id_fkey" FOREIGN KEY ("sku_id") REFERENCES "core"."skus"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_order_lines" ADD CONSTRAINT "wholesale_order_lines_sku_unit_id_sku_id_fkey" FOREIGN KEY ("sku_unit_id", "sku_id") REFERENCES "core"."sku_units"("id", "sku_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_order_picks" ADD CONSTRAINT "wholesale_order_picks_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "core"."wholesale_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_order_picks" ADD CONSTRAINT "wholesale_order_picks_line_id_fkey" FOREIGN KEY ("line_id") REFERENCES "core"."wholesale_order_lines"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_order_picks" ADD CONSTRAINT "wholesale_order_picks_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "core"."inventory_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_receivables" ADD CONSTRAINT "wholesale_receivables_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "core"."wholesale_customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_receivables" ADD CONSTRAINT "wholesale_receivables_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "core"."wholesale_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_receivables" ADD CONSTRAINT "wholesale_receivables_reversal_of_id_fkey" FOREIGN KEY ("reversal_of_id") REFERENCES "core"."wholesale_receivables"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_payment_allocations" ADD CONSTRAINT "wholesale_payment_allocations_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "core"."wholesale_receivables"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."wholesale_payment_allocations" ADD CONSTRAINT "wholesale_payment_allocations_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "core"."wholesale_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ═══════════════════════════════ SQL tay (ADR-020) — CP16 lát 1 ═══════════════════════════════
-- Bán sỉ M16 (§9, §4.7). Thứ tự khóa (ERD §6.2): đơn → lô / số dư (sổ kho) → khách sỉ (số dư công nợ) → code_sequences.

-- ── 1. Ràng buộc dữ liệu ──
ALTER TABLE core.wholesale_price_lists
  ADD CONSTRAINT wholesale_price_lists_code CHECK (code ~ '^BGS[0-9]{1,6}$'),
  ADD CONSTRAINT wholesale_price_lists_name CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  ADD CONSTRAINT wholesale_price_lists_note CHECK (note IS NULL OR length(note) <= 2000),
  ADD CONSTRAINT wholesale_price_lists_valid CHECK (valid_to IS NULL OR valid_to >= valid_from);
ALTER TABLE core.wholesale_price_items
  ADD CONSTRAINT wholesale_price_items_price CHECK (num_nonnulls(price_per_kg, price_per_unit) = 1
    AND COALESCE(price_per_kg, price_per_unit) BETWEEN 1 AND 1000000000),
  ADD CONSTRAINT wholesale_price_items_min CHECK (min_qty_g >= 0 AND min_units >= 0);

ALTER TABLE core.wholesale_customers
  ADD CONSTRAINT wholesale_customers_code CHECK (code ~ '^KS[0-9]{1,6}$'),
  ADD CONSTRAINT wholesale_customers_name CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  ADD CONSTRAINT wholesale_customers_contact CHECK (contact_name IS NULL OR length(btrim(contact_name)) BETWEEN 1 AND 200),
  ADD CONSTRAINT wholesale_customers_phone CHECK ((phone_enc IS NULL) = (phone_hash IS NULL)),
  ADD CONSTRAINT wholesale_customers_tax_code CHECK (tax_code IS NULL OR tax_code ~ '^[0-9]{10}(-[0-9]{3})?$'),
  ADD CONSTRAINT wholesale_customers_credit CHECK (credit_limit IS NULL OR credit_limit BETWEEN 0 AND 100000000000),
  ADD CONSTRAINT wholesale_customers_terms CHECK (payment_terms_days BETWEEN 0 AND 365),
  ADD CONSTRAINT wholesale_customers_note CHECK (note IS NULL OR length(note) <= 2000);

-- đơn: trạng thái ⇒ mốc / người tương ứng (giao thất bại DELIVERING → READY xóa mốc xuất)
ALTER TABLE core.wholesale_orders
  ADD CONSTRAINT wholesale_orders_code CHECK (code ~ '^DS[0-9]{6}-[0-9]{1,6}$'),
  ADD CONSTRAINT wholesale_orders_texts CHECK (
    (delivery_window IS NULL OR length(delivery_window) <= 100)
    AND (recipient_name IS NULL OR length(recipient_name) <= 200)
    AND (delivery_party IS NULL OR length(btrim(delivery_party)) BETWEEN 1 AND 200)
    AND (note IS NULL OR length(note) <= 2000)),
  ADD CONSTRAINT wholesale_orders_discount CHECK (num_nonnulls(discount_bps, discount_amount) <= 1
    AND (discount_bps IS NULL OR discount_bps BETWEEN 1 AND 10000)
    AND (discount_amount IS NULL OR discount_amount BETWEEN 1 AND 100000000000)),
  ADD CONSTRAINT wholesale_orders_fees CHECK (shipping_fee BETWEEN 0 AND 1000000000 AND packing_fee BETWEEN 0 AND 1000000000),
  ADD CONSTRAINT wholesale_orders_amounts CHECK (COALESCE(estimated_total, 0) >= 0 AND COALESCE(actual_subtotal, 0) >= 0
    AND COALESCE(actual_total, 0) >= 0 AND paid_amount >= 0 AND (actual_total IS NULL) = (actual_subtotal IS NULL)),
  ADD CONSTRAINT wholesale_orders_override CHECK ((credit_override_by IS NULL) = (credit_override_reason IS NULL)
    AND (credit_override_reason IS NULL OR length(btrim(credit_override_reason)) BETWEEN 3 AND 500)),
  ADD CONSTRAINT wholesale_orders_party CHECK (delivery_method IS DISTINCT FROM 'OTHER' OR delivery_party IS NOT NULL),
  ADD CONSTRAINT wholesale_orders_lifecycle CHECK (
    (confirmed_at IS NULL) = (confirmed_by IS NULL) AND (picking_at IS NULL) = (picking_by IS NULL)
    AND (ready_at IS NULL) = (ready_by IS NULL) AND (dispatched_at IS NULL) = (dispatched_by IS NULL)
    AND (delivered_at IS NULL) = (delivered_by IS NULL)
    AND (
      (status = 'DRAFT' AND num_nonnulls(confirmed_at, picking_at, ready_at, dispatched_at, delivered_at, paid_at,
         cancelled_at, cancelled_by, cancel_reason, estimated_total, actual_total, due_date) = 0 AND paid_amount = 0)
      OR (status = 'CONFIRMED' AND confirmed_at IS NOT NULL AND estimated_total IS NOT NULL
         AND num_nonnulls(picking_at, ready_at, dispatched_at, delivered_at, paid_at, cancelled_at, actual_total, due_date) = 0)
      OR (status = 'PICKING' AND confirmed_at IS NOT NULL AND picking_at IS NOT NULL
         AND num_nonnulls(ready_at, dispatched_at, delivered_at, paid_at, cancelled_at, actual_total, due_date) = 0)
      OR (status = 'READY' AND picking_at IS NOT NULL AND ready_at IS NOT NULL AND actual_total IS NOT NULL
         AND num_nonnulls(dispatched_at, delivered_at, paid_at, cancelled_at, due_date) = 0)
      OR (status = 'DELIVERING' AND ready_at IS NOT NULL AND dispatched_at IS NOT NULL AND delivery_method IS NOT NULL
         AND num_nonnulls(delivered_at, paid_at, cancelled_at, due_date) = 0)
      OR (status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID') AND ready_at IS NOT NULL AND dispatched_at IS NOT NULL
         AND delivered_at IS NOT NULL AND delivery_method IS NOT NULL AND due_date IS NOT NULL AND cancelled_at IS NULL
         AND (paid_at IS NOT NULL) = (status = 'PAID'))
      -- hủy được trước khi xuất kho (máy trạng thái: DRAFT / CONFIRMED / PICKING / READY)
      OR (status = 'CANCELLED' AND cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL
         AND num_nonnulls(dispatched_at, delivered_at, paid_at, due_date) = 0 AND paid_amount = 0
         AND cancel_reason IS NOT NULL AND length(btrim(cancel_reason)) BETWEEN 3 AND 500)));

ALTER TABLE core.wholesale_order_lines
  ADD CONSTRAINT wholesale_order_lines_line_no CHECK (line_no BETWEEN 1 AND 500),
  ADD CONSTRAINT wholesale_order_lines_ordered CHECK (ordered_g >= 0 AND ordered_units >= 0 AND (ordered_g > 0 OR ordered_units > 0)),
  ADD CONSTRAINT wholesale_order_lines_unit CHECK ((sku_unit_id IS NULL) = (unit_qty IS NULL) AND COALESCE(unit_qty, 1) BETWEEN 1 AND 100000),
  ADD CONSTRAINT wholesale_order_lines_price CHECK (num_nonnulls(price_per_kg, price_per_unit) = 1
    AND COALESCE(price_per_kg, price_per_unit) BETWEEN 1 AND 1000000000
    AND (list_price IS NULL OR list_price BETWEEN 1 AND 1000000000)),
  ADD CONSTRAINT wholesale_order_lines_actual CHECK ((actual_g IS NULL) = (actual_units IS NULL)
    AND (actual_g IS NULL) = (amount IS NULL) AND COALESCE(actual_g, 0) >= 0 AND COALESCE(actual_units, 0) >= 0
    AND COALESCE(amount, 0) >= 0),
  ADD CONSTRAINT wholesale_order_lines_spec CHECK (spec_note IS NULL OR length(spec_note) <= 500);
ALTER TABLE core.wholesale_order_picks
  ADD CONSTRAINT wholesale_order_picks_qty CHECK (qty_g >= 0 AND qty_units >= 0 AND (qty_g > 0 OR qty_units > 0));

-- sổ công nợ: dấu theo loại; đảo = −bản gốc (kiểm trong trigger); phương thức chỉ cho thu / trả lại
ALTER TABLE core.wholesale_receivables
  ADD CONSTRAINT wholesale_receivables_amount CHECK (amount <> 0 AND abs(amount) <= 100000000000),
  ADD CONSTRAINT wholesale_receivables_sign CHECK (CASE entry_type
    WHEN 'INVOICE' THEN amount > 0 AND order_id IS NOT NULL
    WHEN 'PAYMENT' THEN amount < 0
    WHEN 'REFUND' THEN amount > 0 AND order_id IS NULL
    WHEN 'OPENING' THEN order_id IS NULL
    WHEN 'ADJUSTMENT' THEN order_id IS NULL AND note IS NOT NULL AND length(btrim(note)) >= 3
    ELSE true END),
  ADD CONSTRAINT wholesale_receivables_reversal CHECK ((entry_type = 'REVERSAL') = (reversal_of_id IS NOT NULL)),
  ADD CONSTRAINT wholesale_receivables_method CHECK ((method IS NOT NULL) = (entry_type IN ('PAYMENT', 'REFUND'))),
  ADD CONSTRAINT wholesale_receivables_texts CHECK ((reference IS NULL OR length(reference) <= 100)
    AND (note IS NULL OR length(note) <= 500));
-- mỗi đơn đúng một bút toán phát sinh
CREATE UNIQUE INDEX wholesale_receivables_invoice_order ON core.wholesale_receivables (order_id) WHERE entry_type = 'INVOICE';
ALTER TABLE core.wholesale_payment_allocations
  ADD CONSTRAINT wholesale_payment_allocations_amount CHECK (amount > 0);

-- ── 2. Bảng giá: giá / kg cho hàng tính theo cân, giá / đơn vị cho hàng đếm; không bán sỉ giỏ (CP17) / dịch vụ (phí nằm trên đơn) ──
CREATE OR REPLACE FUNCTION core.wholesale_price_kind_ok(p_sku uuid, p_per_kg bigint, p_per_unit bigint) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN s.sale_unit_type IN ('WEIGHT', 'PIECE_BY_WEIGHT', 'PACK_VARIABLE') THEN p_per_kg IS NOT NULL AND p_per_unit IS NULL
              WHEN s.sale_unit_type IN ('BUNDLE', 'SERVICE') THEN false
              ELSE p_per_unit IS NOT NULL AND p_per_kg IS NULL END
  FROM core.skus s WHERE s.id = p_sku
$$;
GRANT EXECUTE ON FUNCTION core.wholesale_price_kind_ok(uuid, bigint, bigint) TO app_rw;

CREATE OR REPLACE FUNCTION core.wholesale_price_item_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.price_list_id <> OLD.price_list_id OR NEW.sku_id <> OLD.sku_id) THEN
    RAISE EXCEPTION 'wholesale_price_items: không đổi bảng giá / mặt hàng của dòng' USING ERRCODE = '23514';
  END IF;
  IF core.wholesale_price_kind_ok(NEW.sku_id, NEW.price_per_kg, NEW.price_per_unit) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'wholesale_price_items: loại giá không khớp kiểu bán của mặt hàng' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER wholesale_price_item_guard BEFORE INSERT OR UPDATE ON core.wholesale_price_items
  FOR EACH ROW EXECUTE FUNCTION core.wholesale_price_item_guard();

-- ── 3. Đơn sỉ: máy trạng thái (wholesale_order.json) ──
-- Nội dung (khách, nơi xuất, dòng) chỉ sửa ở đơn tạm; chiết khấu / phí tới lúc soạn xong; thông tin giao tới lúc xuất.
-- Tiền dự kiến chốt lúc xác nhận; tiền thực lúc soạn xong (T14); hạn trả lúc giao xong. Sau giao xong, trạng thái suy ra từ
-- số đã trả (đã giao / trả một phần / đã trả) — số đã trả chỉ hàm phân bổ ghi (app_rw không có quyền cột).
CREATE OR REPLACE FUNCTION core.wholesale_order_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE terms integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'wholesale_orders: chỉ xóa được đơn tạm' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'wholesale_orders: đơn mới phải là đơn tạm' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'CANCELLED' THEN
    RAISE EXCEPTION 'wholesale_orders: đơn đã hủy không sửa được' USING ERRCODE = '23514';
  END IF;
  -- đã trả / trả một phần không đặt tay: chỉ "giao xong" (DELIVERED), trigger suy ra theo số đã trả
  IF NEW.status IN ('PARTIALLY_PAID', 'PAID') AND NEW.status <> OLD.status AND OLD.status NOT IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID') THEN
    RAISE EXCEPTION 'wholesale_orders: phải giao xong trước khi tính đã trả' USING ERRCODE = '23514';
  END IF;
  IF NEW.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID') THEN
    NEW.status := CASE WHEN NEW.paid_amount >= NEW.actual_total THEN 'PAID'
                       WHEN NEW.paid_amount > 0 THEN 'PARTIALLY_PAID' ELSE 'DELIVERED' END;
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'DRAFT' AND NEW.status IN ('CONFIRMED', 'CANCELLED'))
    OR (OLD.status = 'CONFIRMED' AND NEW.status IN ('PICKING', 'CANCELLED'))
    OR (OLD.status = 'PICKING' AND NEW.status IN ('READY', 'CANCELLED'))
    OR (OLD.status = 'READY' AND NEW.status IN ('DELIVERING', 'DELIVERED', 'PARTIALLY_PAID', 'PAID', 'CANCELLED'))
    OR (OLD.status = 'DELIVERING' AND NEW.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID', 'READY'))
    OR (OLD.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID') AND NEW.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID'))) THEN
    RAISE EXCEPTION 'wholesale_orders: chuyển trạng thái % → % không hợp lệ', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  IF OLD.status <> 'DRAFT' AND (NEW.customer_id <> OLD.customer_id OR NEW.location_id <> OLD.location_id) THEN
    RAISE EXCEPTION 'wholesale_orders: không đổi khách / nơi xuất sau đơn tạm' USING ERRCODE = '23514';
  END IF;
  IF OLD.status NOT IN ('DRAFT', 'CONFIRMED', 'PICKING')
     AND (NEW.discount_bps IS DISTINCT FROM OLD.discount_bps OR NEW.discount_amount IS DISTINCT FROM OLD.discount_amount
       OR NEW.shipping_fee <> OLD.shipping_fee OR NEW.packing_fee <> OLD.packing_fee) THEN
    RAISE EXCEPTION 'wholesale_orders: không đổi chiết khấu / phí sau khi soạn xong' USING ERRCODE = '23514';
  END IF;
  IF OLD.status NOT IN ('DRAFT', 'CONFIRMED', 'PICKING', 'READY')
     AND (NEW.delivery_date IS DISTINCT FROM OLD.delivery_date OR NEW.delivery_window IS DISTINCT FROM OLD.delivery_window
       OR NEW.delivery_address_enc IS DISTINCT FROM OLD.delivery_address_enc OR NEW.recipient_name IS DISTINCT FROM OLD.recipient_name
       OR NEW.recipient_phone_enc IS DISTINCT FROM OLD.recipient_phone_enc
       OR NEW.delivery_method IS DISTINCT FROM OLD.delivery_method OR NEW.delivery_party IS DISTINCT FROM OLD.delivery_party) THEN
    RAISE EXCEPTION 'wholesale_orders: không đổi thông tin / cách giao sau khi xuất' USING ERRCODE = '23514';
  END IF;
  -- chốt số theo bước
  IF NEW.estimated_total IS DISTINCT FROM OLD.estimated_total AND NOT (NEW.status = 'CONFIRMED' AND OLD.status = 'DRAFT') THEN
    RAISE EXCEPTION 'wholesale_orders: tiền dự kiến chỉ chốt lúc xác nhận' USING ERRCODE = '23514';
  END IF;
  IF (NEW.actual_total IS DISTINCT FROM OLD.actual_total OR NEW.actual_subtotal IS DISTINCT FROM OLD.actual_subtotal)
     AND NOT (NEW.status = 'READY' AND OLD.status = 'PICKING') THEN
    RAISE EXCEPTION 'wholesale_orders: tiền thực chỉ chốt lúc soạn xong' USING ERRCODE = '23514';
  END IF;
  IF (NEW.credit_override_by IS DISTINCT FROM OLD.credit_override_by OR NEW.credit_override_reason IS DISTINCT FROM OLD.credit_override_reason)
     AND NOT (OLD.status = 'DRAFT' AND NEW.status IN ('DRAFT', 'CONFIRMED')) THEN
    RAISE EXCEPTION 'wholesale_orders: xác nhận vượt hạn mức chỉ ghi ở đơn tạm / lúc xác nhận' USING ERRCODE = '23514';
  END IF;
  -- người thực hiện chỉ ghi đúng lúc chuyển bước; giao thất bại (DELIVERING → READY) xóa người / mốc xuất
  IF NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by AND NOT (NEW.status = 'CONFIRMED' AND OLD.status = 'DRAFT') THEN
    RAISE EXCEPTION 'wholesale_orders: người xác nhận chỉ ghi lúc xác nhận' USING ERRCODE = '23514';
  END IF;
  IF NEW.picking_by IS DISTINCT FROM OLD.picking_by AND NOT (NEW.status = 'PICKING' AND OLD.status = 'CONFIRMED') THEN
    RAISE EXCEPTION 'wholesale_orders: người soạn chỉ ghi lúc bắt đầu soạn' USING ERRCODE = '23514';
  END IF;
  IF NEW.ready_by IS DISTINCT FROM OLD.ready_by AND NOT (NEW.status = 'READY' AND OLD.status = 'PICKING') THEN
    RAISE EXCEPTION 'wholesale_orders: người chốt soạn chỉ ghi lúc soạn xong' USING ERRCODE = '23514';
  END IF;
  IF NEW.dispatched_by IS DISTINCT FROM OLD.dispatched_by
     AND NOT (OLD.status = 'READY' AND NEW.status NOT IN ('READY', 'CANCELLED'))
     AND NOT (OLD.status = 'DELIVERING' AND NEW.status = 'READY' AND NEW.dispatched_by IS NULL) THEN
    RAISE EXCEPTION 'wholesale_orders: người xuất chỉ ghi lúc xuất' USING ERRCODE = '23514';
  END IF;
  IF NEW.delivered_by IS DISTINCT FROM OLD.delivered_by
     AND NOT (OLD.status IN ('READY', 'DELIVERING') AND NEW.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID')) THEN
    RAISE EXCEPTION 'wholesale_orders: người giao xong chỉ ghi lúc giao xong' USING ERRCODE = '23514';
  END IF;
  IF (NEW.cancelled_by IS DISTINCT FROM OLD.cancelled_by OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason)
     AND NEW.status <> 'CANCELLED' THEN
    RAISE EXCEPTION 'wholesale_orders: thông tin hủy chỉ ghi lúc hủy' USING ERRCODE = '23514';
  END IF;
  -- mốc do server đặt
  IF NEW.status = 'CONFIRMED' AND OLD.status = 'DRAFT' THEN NEW.confirmed_at := now(); END IF;
  IF NEW.status = 'PICKING' AND OLD.status = 'CONFIRMED' THEN NEW.picking_at := now(); END IF;
  IF NEW.status = 'READY' AND OLD.status = 'PICKING' THEN NEW.ready_at := now(); END IF;
  IF OLD.status = 'READY' AND NEW.status NOT IN ('READY', 'CANCELLED') THEN NEW.dispatched_at := now(); END IF;
  IF OLD.status = 'DELIVERING' AND NEW.status = 'READY' THEN NEW.dispatched_at := NULL; END IF;
  IF OLD.status IN ('READY', 'DELIVERING') AND NEW.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID') THEN
    NEW.delivered_at := now();
    SELECT payment_terms_days INTO terms FROM core.wholesale_customers WHERE id = NEW.customer_id;
    NEW.due_date := (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + COALESCE(terms, 0);
  ELSIF NEW.due_date IS DISTINCT FROM OLD.due_date THEN
    RAISE EXCEPTION 'wholesale_orders: hạn trả chỉ đặt lúc giao xong' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'PAID' AND OLD.status <> 'PAID' THEN NEW.paid_at := now();
  ELSIF NEW.status <> 'PAID' THEN NEW.paid_at := NULL;
  ELSE NEW.paid_at := OLD.paid_at; END IF;
  -- hủy: tiền cọc đã phân bổ trở thành tiền khách trả trước (phân bổ tính lại ở trigger sau)
  IF NEW.status = 'CANCELLED' THEN NEW.cancelled_at := now(); NEW.paid_amount := 0; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER wholesale_order_guard BEFORE INSERT OR UPDATE OR DELETE ON core.wholesale_orders
  FOR EACH ROW EXECUTE FUNCTION core.wholesale_order_guard();

-- Dòng: thêm / xóa / sửa ở đơn tạm; số thực + thành tiền chỉ ghi khi đang soạn; không chuyển dòng sang đơn / mặt hàng khác
CREATE OR REPLACE FUNCTION core.wholesale_order_line_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE st core."WholesaleOrderStatus";
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT status INTO st FROM core.wholesale_orders WHERE id = OLD.order_id;
    IF st IS NULL OR st = 'DRAFT' THEN RETURN OLD; END IF;  -- xóa dây chuyền đơn tạm
    RAISE EXCEPTION 'wholesale_order_lines: đơn không còn là đơn tạm' USING ERRCODE = '23514';
  END IF;
  SELECT status INTO st FROM core.wholesale_orders WHERE id = NEW.order_id;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.order_id <> OLD.order_id OR NEW.sku_id <> OLD.sku_id THEN
      RAISE EXCEPTION 'wholesale_order_lines: không đổi đơn / mặt hàng của dòng' USING ERRCODE = '23514';
    END IF;
    IF st = 'PICKING' THEN
      IF NEW.line_no <> OLD.line_no OR NEW.sku_unit_id IS DISTINCT FROM OLD.sku_unit_id OR NEW.unit_qty IS DISTINCT FROM OLD.unit_qty
         OR NEW.ordered_g <> OLD.ordered_g OR NEW.ordered_units <> OLD.ordered_units
         OR NEW.price_per_kg IS DISTINCT FROM OLD.price_per_kg OR NEW.price_per_unit IS DISTINCT FROM OLD.price_per_unit
         OR NEW.list_price IS DISTINCT FROM OLD.list_price OR NEW.spec_note IS DISTINCT FROM OLD.spec_note THEN
        RAISE EXCEPTION 'wholesale_order_lines: đang soạn chỉ ghi số thực / thành tiền' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  IF st IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'wholesale_order_lines: đơn không còn là đơn tạm' USING ERRCODE = '23514';
  END IF;
  IF NEW.actual_g IS NOT NULL THEN
    RAISE EXCEPTION 'wholesale_order_lines: số thực chỉ ghi khi đang soạn' USING ERRCODE = '23514';
  END IF;
  IF core.wholesale_price_kind_ok(NEW.sku_id, NEW.price_per_kg, NEW.price_per_unit) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'wholesale_order_lines: loại giá không khớp kiểu bán của mặt hàng' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER wholesale_order_line_guard BEFORE INSERT OR UPDATE OR DELETE ON core.wholesale_order_lines
  FOR EACH ROW EXECUTE FUNCTION core.wholesale_order_line_guard();

-- Lô soạn: chỉ khi đang soạn; lô cùng mặt hàng với dòng; dòng thuộc đúng đơn; mốc cân do server đặt
CREATE OR REPLACE FUNCTION core.wholesale_order_pick_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE st core."WholesaleOrderStatus"; l_order uuid; l_sku uuid; b_sku uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT status INTO st FROM core.wholesale_orders WHERE id = OLD.order_id;
    IF st IS NULL OR st = 'PICKING' THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'wholesale_order_picks: chỉ sửa lô soạn khi đang soạn' USING ERRCODE = '23514';
  END IF;
  SELECT status INTO st FROM core.wholesale_orders WHERE id = NEW.order_id;
  IF st IS DISTINCT FROM 'PICKING' THEN
    RAISE EXCEPTION 'wholesale_order_picks: chỉ sửa lô soạn khi đang soạn' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.order_id <> OLD.order_id OR NEW.line_id <> OLD.line_id OR NEW.batch_id <> OLD.batch_id) THEN
    RAISE EXCEPTION 'wholesale_order_picks: không đổi đơn / dòng / lô' USING ERRCODE = '23514';
  END IF;
  SELECT order_id, sku_id INTO l_order, l_sku FROM core.wholesale_order_lines WHERE id = NEW.line_id;
  SELECT sku_id INTO b_sku FROM core.inventory_batches WHERE id = NEW.batch_id;
  IF l_order IS DISTINCT FROM NEW.order_id OR b_sku IS DISTINCT FROM l_sku THEN
    RAISE EXCEPTION 'wholesale_order_picks: lô / dòng không khớp đơn' USING ERRCODE = '23514';
  END IF;
  NEW.weighed_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER wholesale_order_pick_guard BEFORE INSERT OR UPDATE OR DELETE ON core.wholesale_order_picks
  FOR EACH ROW EXECUTE FUNCTION core.wholesale_order_pick_guard();

-- ── 4. Sổ công nợ: chỉ thêm; số dư khách = Σ sổ (trigger SECURITY DEFINER — app_rw không ghi số dư) ──
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON core.wholesale_receivables
  FOR EACH ROW EXECUTE FUNCTION core.raise_immutable();
CREATE TRIGGER immutable_truncate BEFORE TRUNCATE ON core.wholesale_receivables
  FOR EACH STATEMENT EXECUTE FUNCTION core.raise_immutable();

-- kiểm bút toán (chạy dưới quyền người ghi): đơn thuộc khách; phát sinh = tiền thực của đơn đã giao xong; thu gắn đơn chỉ
-- khi đơn đã xác nhận, chưa hủy; đảo = −bản gốc cùng khách / đơn, không đảo phát sinh / bút toán đảo; ngày ghi ≤ hôm nay
CREATE OR REPLACE FUNCTION core.wholesale_receivable_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE o_customer uuid; o_status core."WholesaleOrderStatus"; o_total bigint;
        r_customer uuid; r_type core."ReceivableEntryType"; r_amount bigint; r_order uuid; r_found boolean;
BEGIN
  NEW.created_at := now();
  IF NEW.occurred_on > (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
    RAISE EXCEPTION 'wholesale_receivables: ngày ghi không được ở tương lai' USING ERRCODE = '23514';
  END IF;
  IF NEW.order_id IS NOT NULL THEN
    SELECT customer_id, status, actual_total INTO o_customer, o_status, o_total
      FROM core.wholesale_orders WHERE id = NEW.order_id;
    IF o_customer IS DISTINCT FROM NEW.customer_id THEN
      RAISE EXCEPTION 'wholesale_receivables: đơn không thuộc khách' USING ERRCODE = '23514';
    END IF;
    IF NEW.entry_type = 'INVOICE' AND (o_status NOT IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID') OR o_total IS DISTINCT FROM NEW.amount) THEN
      RAISE EXCEPTION 'wholesale_receivables: phát sinh phải bằng tiền thực của đơn đã giao xong' USING ERRCODE = '23514';
    END IF;
    IF NEW.entry_type = 'PAYMENT' AND o_status IN ('DRAFT', 'CANCELLED') THEN
      RAISE EXCEPTION 'wholesale_receivables: không thu cho đơn tạm / đã hủy' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.entry_type = 'REVERSAL' THEN
    SELECT true, customer_id, entry_type, amount, order_id INTO r_found, r_customer, r_type, r_amount, r_order
      FROM core.wholesale_receivables WHERE id = NEW.reversal_of_id;
    IF r_found IS NULL OR r_customer <> NEW.customer_id OR r_type IN ('INVOICE', 'REVERSAL')
       OR r_amount <> -NEW.amount OR r_order IS DISTINCT FROM NEW.order_id THEN
      RAISE EXCEPTION 'wholesale_receivables: bút toán đảo không khớp bản gốc' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER wholesale_receivable_guard BEFORE INSERT ON core.wholesale_receivables
  FOR EACH ROW EXECUTE FUNCTION core.wholesale_receivable_guard();

CREATE OR REPLACE FUNCTION core.wholesale_balance_apply() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE core.wholesale_customers SET balance_amount = balance_amount + NEW.amount WHERE id = NEW.customer_id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION core.wholesale_balance_apply() FROM PUBLIC;
CREATE TRIGGER wholesale_balance_apply AFTER INSERT ON core.wholesale_receivables
  FOR EACH ROW EXECUTE FUNCTION core.wholesale_balance_apply();

-- ── 5. Phân bổ khoản thu cho đơn (tính lại toàn bộ cho một khách) ──
-- Quỹ = các bút toán âm (thu, đầu kỳ / điều chỉnh âm) chưa bị đảo, theo ngày ghi. Thu gắn đơn ⇒ đơn đó trước (tới tiền thực,
-- hoặc tiền dự kiến khi chưa soạn xong — tiền cọc). Phần còn lại trả nợ không theo đơn (đầu kỳ / điều chỉnh dương / trả lại
-- tiền) trước, rồi các đơn đã giao theo ngày giao sớm nhất. Đơn đã hủy không giữ phân bổ (thành tiền khách trả trước).
-- Chạy tự động (trigger bên dưới) sau mỗi bút toán và mỗi lần đơn soạn xong / giao xong / hủy.
-- Thứ tự khóa bán sỉ (ngoại lệ ERD §6.2, ghi ở CP16.md): khách sỉ (FOR UPDATE) TRƯỚC đơn sỉ → lô → số dư kho → mã.
-- Mọi giao dịch đụng đơn sỉ / sổ công nợ PHẢI khóa dòng khách trước; hàm khóa lại (không chờ nếu đã giữ).
CREATE OR REPLACE FUNCTION core.wholesale_allocate(p_customer uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE f record; o record; avail bigint; take bigint; other_debt bigint; d bigint;
        dues jsonb := '{}'::jsonb;
BEGIN
  PERFORM 1 FROM core.wholesale_customers WHERE id = p_customer FOR UPDATE;
  DELETE FROM core.wholesale_payment_allocations a USING core.wholesale_orders w
   WHERE a.order_id = w.id AND w.customer_id = p_customer;
  FOR o IN SELECT id, COALESCE(actual_total, estimated_total, 0) AS due FROM core.wholesale_orders
            WHERE customer_id = p_customer AND status NOT IN ('DRAFT', 'CANCELLED') LOOP
    dues := dues || jsonb_build_object(o.id::text, o.due);
  END LOOP;
  -- nợ không theo đơn (bút toán dương, không phải phát sinh đơn, chưa bị đảo)
  SELECT COALESCE(sum(r.amount), 0) INTO other_debt FROM core.wholesale_receivables r
   WHERE r.customer_id = p_customer AND r.amount > 0 AND r.entry_type NOT IN ('INVOICE', 'REVERSAL')
     AND NOT EXISTS (SELECT 1 FROM core.wholesale_receivables x WHERE x.reversal_of_id = r.id);
  FOR f IN
    SELECT r.id, -r.amount AS amt, r.order_id FROM core.wholesale_receivables r
     WHERE r.customer_id = p_customer AND r.amount < 0 AND r.entry_type <> 'REVERSAL'
       AND NOT EXISTS (SELECT 1 FROM core.wholesale_receivables x WHERE x.reversal_of_id = r.id)
     ORDER BY r.occurred_on, r.created_at, r.id
  LOOP
    avail := f.amt;
    -- 1) đơn được chỉ định
    IF f.order_id IS NOT NULL AND dues ? f.order_id::text THEN
      d := (dues ->> f.order_id::text)::bigint;
      take := least(avail, d);
      IF take > 0 THEN
        INSERT INTO core.wholesale_payment_allocations (payment_id, order_id, amount) VALUES (f.id, f.order_id, take);
        dues := jsonb_set(dues, ARRAY[f.order_id::text], to_jsonb(d - take));
        avail := avail - take;
      END IF;
    END IF;
    -- 2) nợ không theo đơn
    IF avail > 0 AND other_debt > 0 THEN
      take := least(avail, other_debt);
      other_debt := other_debt - take;
      avail := avail - take;
    END IF;
    -- 3) đơn đã giao, giao sớm nhất trước
    IF avail > 0 THEN
      FOR o IN SELECT id FROM core.wholesale_orders
                WHERE customer_id = p_customer AND status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID')
                ORDER BY delivered_at, code LOOP
        EXIT WHEN avail = 0;
        d := (dues ->> o.id::text)::bigint;
        CONTINUE WHEN d <= 0;
        take := least(avail, d);
        INSERT INTO core.wholesale_payment_allocations AS a (payment_id, order_id, amount) VALUES (f.id, o.id, take)
          ON CONFLICT (payment_id, order_id) DO UPDATE SET amount = a.amount + EXCLUDED.amount;
        dues := jsonb_set(dues, ARRAY[o.id::text], to_jsonb(d - take));
        avail := avail - take;
      END LOOP;
    END IF;
  END LOOP;
  -- số đã trả; sau giao xong trigger đơn suy ra trạng thái (đặt lại DELIVERED để trigger tính)
  UPDATE core.wholesale_orders w
     SET paid_amount = COALESCE((SELECT sum(a.amount) FROM core.wholesale_payment_allocations a WHERE a.order_id = w.id), 0),
         status = CASE WHEN w.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID') THEN 'DELIVERED'::core."WholesaleOrderStatus" ELSE w.status END
   WHERE w.customer_id = p_customer AND w.status NOT IN ('DRAFT', 'CANCELLED')
     AND (w.paid_amount <> COALESCE((SELECT sum(a.amount) FROM core.wholesale_payment_allocations a WHERE a.order_id = w.id), 0)
       OR w.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID'));
END $$;
REVOKE ALL ON FUNCTION core.wholesale_allocate(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.wholesale_allocate(uuid) TO app_rw;

CREATE OR REPLACE FUNCTION core.wholesale_allocate_after() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM core.wholesale_allocate(NEW.customer_id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION core.wholesale_allocate_after() FROM PUBLIC;
CREATE TRIGGER wholesale_allocate_after AFTER INSERT ON core.wholesale_receivables
  FOR EACH ROW EXECUTE FUNCTION core.wholesale_allocate_after();
-- đơn: soạn xong (tiền thực thay tiền dự kiến), giao xong (vào hàng đợi trả theo ngày giao), hủy (bỏ phân bổ). Không bắt
-- các cập nhật do chính hàm phân bổ (đã giao ⇄ đã trả) ⇒ không đệ quy.
CREATE TRIGGER wholesale_allocate_after AFTER UPDATE OF status ON core.wholesale_orders
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND (NEW.status IN ('READY', 'CANCELLED')
    OR (NEW.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID') AND OLD.status NOT IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID'))))
  EXECUTE FUNCTION core.wholesale_allocate_after();

-- ── 6. Đối soát công nợ (lệnh nghiệm thu — REGRESSION.md): rỗng = khớp ──
-- số dư khách = Σ sổ; số đã trả của đơn = Σ phân bổ; phát sinh = tiền thực; phân bổ của một khoản ≤ khoản đó
CREATE OR REPLACE FUNCTION core.receivable_reconcile()
  RETURNS TABLE (kind text, ref_id uuid, expected bigint, actual bigint)
  LANGUAGE sql STABLE SET search_path = pg_catalog
AS $$
  SELECT 'customer_balance', c.id, COALESCE(s.total, 0), c.balance_amount
    FROM core.wholesale_customers c
    LEFT JOIN (SELECT customer_id, sum(amount)::bigint AS total FROM core.wholesale_receivables GROUP BY customer_id) s
      ON s.customer_id = c.id
   WHERE COALESCE(s.total, 0) <> c.balance_amount
  UNION ALL
  SELECT 'order_paid', w.id, COALESCE(a.total, 0), w.paid_amount
    FROM core.wholesale_orders w
    LEFT JOIN (SELECT order_id, sum(amount)::bigint AS total FROM core.wholesale_payment_allocations GROUP BY order_id) a
      ON a.order_id = w.id
   WHERE COALESCE(a.total, 0) <> w.paid_amount
  UNION ALL
  SELECT 'order_invoice', w.id, w.actual_total, COALESCE(r.amount, 0)
    FROM core.wholesale_orders w
    LEFT JOIN core.wholesale_receivables r ON r.order_id = w.id AND r.entry_type = 'INVOICE'
   WHERE w.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID') AND COALESCE(r.amount, 0) <> w.actual_total
  UNION ALL
  SELECT 'payment_overallocated', r.id, -r.amount, sum(a.amount)::bigint
    FROM core.wholesale_receivables r JOIN core.wholesale_payment_allocations a ON a.payment_id = r.id
   GROUP BY r.id, r.amount HAVING sum(a.amount) > -r.amount
$$;
GRANT EXECUTE ON FUNCTION core.receivable_reconcile() TO app_rw;

-- ── 7. Thời điểm do server đặt ──
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['core.wholesale_price_lists', 'core.wholesale_price_items', 'core.wholesale_customers',
                           'core.wholesale_orders', 'core.wholesale_order_lines'] LOOP
    EXECUTE format('CREATE TRIGGER set_created BEFORE INSERT ON %s FOR EACH ROW EXECUTE FUNCTION core.set_created_now()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['core.wholesale_price_lists', 'core.wholesale_price_items', 'core.wholesale_customers',
                           'core.wholesale_orders'] LOOP
    EXECUTE format('CREATE TRIGGER touch_updated BEFORE UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at()', t);
  END LOOP;
END $$;

-- ── 8. Quyền (ADR-011): thu UPDATE / DELETE / TRUNCATE mặc định, mở theo cột ──
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['core.wholesale_price_lists', 'core.wholesale_price_items', 'core.wholesale_customers',
                           'core.wholesale_orders', 'core.wholesale_order_lines', 'core.wholesale_order_picks',
                           'core.wholesale_receivables', 'core.wholesale_payment_allocations'] LOOP
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %s FROM app_rw', t);
  END LOOP;
END $$;
-- phân bổ chỉ qua hàm; khách sỉ chỉ lưu trữ (không xóa); số dư / số đã trả không có quyền cột
REVOKE INSERT ON core.wholesale_payment_allocations FROM app_rw;
GRANT UPDATE (name, note, valid_from, valid_to, version, updated_at, archived_at) ON core.wholesale_price_lists TO app_rw;
GRANT UPDATE (price_per_kg, price_per_unit, min_qty_g, min_units, updated_at) ON core.wholesale_price_items TO app_rw;
GRANT DELETE ON core.wholesale_price_items TO app_rw;
GRANT UPDATE (name, contact_name, phone_enc, phone_hash, address_enc, tax_code, price_list_id, credit_limit, payment_terms_days,
              note, version, updated_at, archived_at) ON core.wholesale_customers TO app_rw;
GRANT UPDATE (customer_id, location_id, status, delivery_date, delivery_window, delivery_address_enc, recipient_name,
              recipient_phone_enc, discount_bps, discount_amount, shipping_fee, packing_fee, estimated_total, actual_subtotal,
              actual_total, credit_override_by, credit_override_reason, delivery_method, delivery_party, note, version,
              updated_at, confirmed_by, picking_by, ready_by, dispatched_by, delivered_by, cancelled_by, cancel_reason)
  ON core.wholesale_orders TO app_rw;
GRANT DELETE ON core.wholesale_orders TO app_rw;
GRANT UPDATE (line_no, sku_unit_id, unit_qty, ordered_g, ordered_units, price_per_kg, price_per_unit, list_price, spec_note,
              actual_g, actual_units, amount) ON core.wholesale_order_lines TO app_rw;
GRANT DELETE ON core.wholesale_order_lines TO app_rw;
GRANT UPDATE (qty_g, qty_units, weighed_by) ON core.wholesale_order_picks TO app_rw;
GRANT DELETE ON core.wholesale_order_picks TO app_rw;
