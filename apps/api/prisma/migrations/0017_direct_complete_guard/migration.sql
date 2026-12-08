-- CP06 cổng (review cơ sở dữ liệu): phiếu tạm → hoàn thành thẳng chỉ hợp lệ với KIỂM KÊ trong định mức. Phiếu hủy hàng và
-- phiếu dùng nội bộ luôn phải qua chờ duyệt (có người duyệt — FR-INV-14, T22); chặn ở cơ sở dữ liệu làm lớp bảo vệ thứ hai
-- nếu tầng dịch vụ sau này đi nhầm đường. Trigger riêng (không sửa approval_document_guard của 0014).
CREATE OR REPLACE FUNCTION core.approval_direct_complete_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF OLD.status = 'DRAFT' AND NEW.status = 'COMPLETED' THEN
    RAISE EXCEPTION '%: phiếu tạm phải gửi duyệt trước khi hoàn thành', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER approval_direct_complete_guard BEFORE UPDATE ON core.spoilage_logs
  FOR EACH ROW EXECUTE FUNCTION core.approval_direct_complete_guard();
CREATE TRIGGER approval_direct_complete_guard BEFORE UPDATE ON core.internal_use_logs
  FOR EACH ROW EXECUTE FUNCTION core.approval_direct_complete_guard();
