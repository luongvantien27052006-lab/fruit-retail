-- CP05 lát 6a (NC-42): thiết bị (máy tính bảng) đặt ở KHO TỔNG — nhân viên kho đăng nhập mã số cá nhân trên máy của kho
-- để nhận hàng. Trước đây thiết bị và mã ghi danh luôn gắn một cửa hàng.

-- AlterTable
ALTER TABLE "core"."pos_devices" ADD COLUMN     "warehouse_id" UUID,
ALTER COLUMN "store_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "core"."pos_enrollment_codes" ADD COLUMN     "warehouse_id" UUID,
ALTER COLUMN "store_id" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "pos_devices_warehouse_id_idx" ON "core"."pos_devices"("warehouse_id");

-- CreateIndex
CREATE INDEX "pos_enrollment_codes_warehouse_id_expires_at_idx" ON "core"."pos_enrollment_codes"("warehouse_id", "expires_at");

-- AddForeignKey
ALTER TABLE "core"."pos_devices" ADD CONSTRAINT "pos_devices_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "core"."warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core"."pos_enrollment_codes" ADD CONSTRAINT "pos_enrollment_codes_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "core"."warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ═══════════════════════════════ SQL tay (ADR-020) ═══════════════════════════════
-- Đúng MỘT nơi đặt máy: cửa hàng hoặc kho tổng. Quầy chỉ có ở cửa hàng.
ALTER TABLE core.pos_devices
  ADD CONSTRAINT pos_devices_owner CHECK (num_nonnulls(store_id, warehouse_id) = 1),
  ADD CONSTRAINT pos_devices_register_store CHECK (register_id IS NULL OR store_id IS NOT NULL);
ALTER TABLE core.pos_enrollment_codes
  ADD CONSTRAINT pos_enrollment_codes_owner CHECK (num_nonnulls(store_id, warehouse_id) = 1);

-- Nơi đặt máy bất biến: so sánh bằng IS DISTINCT FROM (cột có thể NULL — `<>` với NULL không bao giờ đúng)
CREATE OR REPLACE FUNCTION core.pos_device_transition() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' THEN
      RAISE EXCEPTION 'pos_devices: thiết bị mới phải PENDING (kích hoạt sau)' USING ERRCODE = 'check_violation';
    END IF;
    NEW.registered_at := now();
    RETURN NEW;
  END IF;
  IF OLD.status = 'REVOKED' THEN
    RAISE EXCEPTION 'pos_devices: thiết bị đã thu hồi không sửa được (đăng ký thiết bị mới)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.public_key <> OLD.public_key OR NEW.fingerprint <> OLD.fingerprint
     OR NEW.store_id IS DISTINCT FROM OLD.store_id OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
     OR NEW.registered_at <> OLD.registered_at
     OR (OLD.activated_at IS NOT NULL AND (NEW.activated_at IS DISTINCT FROM OLD.activated_at OR NEW.activated_by IS DISTINCT FROM OLD.activated_by)) THEN
    RAISE EXCEPTION 'pos_devices: không đổi được khóa/nơi đặt máy/mốc đăng ký/kích hoạt' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'PENDING' AND NEW.status IN ('ACTIVE', 'REVOKED'))
    OR (OLD.status = 'ACTIVE' AND NEW.status = 'REVOKED')) THEN
    RAISE EXCEPTION 'pos_devices: chuyển trạng thái % → % không hợp lệ', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  -- mốc kích hoạt/thu hồi do server đặt
  IF NEW.status = 'ACTIVE' AND OLD.status = 'PENDING' THEN NEW.activated_at := now(); END IF;
  IF NEW.status = 'REVOKED' AND OLD.status <> 'REVOKED' THEN NEW.revoked_at := now(); END IF;
  RETURN NEW;
END;
$$;

-- Mã ghi danh: thiết bị dùng mã phải PENDING và cùng NƠI ĐẶT MÁY (cửa hàng hoặc kho tổng) với mã
CREATE OR REPLACE FUNCTION core.pos_enrollment_code_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := now();
    IF NEW.used_at IS NOT NULL OR NEW.used_by_device_id IS NOT NULL THEN
      RAISE EXCEPTION 'pos_enrollment_codes: mã mới phải chưa dùng' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.used_at IS NOT NULL THEN
    RAISE EXCEPTION 'pos_enrollment_codes: mã đã dùng' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.used_at IS NULL THEN
    RETURN NEW;
  END IF;
  NEW.used_at := now();
  IF NEW.used_at >= OLD.expires_at THEN
    RAISE EXCEPTION 'pos_enrollment_codes: mã đã hết hạn' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.pos_devices d
                 WHERE d.id = NEW.used_by_device_id AND d.status = 'PENDING'
                   AND d.store_id IS NOT DISTINCT FROM OLD.store_id
                   AND d.warehouse_id IS NOT DISTINCT FROM OLD.warehouse_id) THEN
    RAISE EXCEPTION 'pos_enrollment_codes: thiết bị phải PENDING và cùng nơi đặt máy với mã' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
