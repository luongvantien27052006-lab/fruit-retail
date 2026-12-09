-- CP16 lát 4 (review): "soạn lại" READY → PICKING — lô hết hạn / ngừng bán / thiếu tồn giữa lúc soạn xong và lúc xuất,
-- hoặc hàng hỏng sau giao thất bại: không còn lối nào ngoài hủy đơn. Soạn lại xóa tiền thực + người / mốc soạn xong (chốt
-- lại khi soạn xong lần sau, T14 kiểm lại). Chưa trừ kho ở READY nên không có phát sinh cần đảo. Chỉ thay hàm guard.
CREATE OR REPLACE FUNCTION core.wholesale_order_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE terms integer; sub bigint; bad integer; n integer;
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
    NEW.paid_amount := 0;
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
    OR (OLD.status = 'READY' AND NEW.status IN ('DELIVERING', 'DELIVERED', 'PARTIALLY_PAID', 'PAID', 'CANCELLED', 'PICKING'))
    OR (OLD.status = 'DELIVERING' AND NEW.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID', 'READY'))
    OR (OLD.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID') AND NEW.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID'))) THEN
    RAISE EXCEPTION 'wholesale_orders: chuyển trạng thái % → % không hợp lệ', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'READY' AND NEW.status IN ('DELIVERED', 'PARTIALLY_PAID', 'PAID') AND NEW.delivery_method IS DISTINCT FROM 'SELF_PICKUP' THEN
    RAISE EXCEPTION 'wholesale_orders: giao xong ngay khi soạn xong chỉ khi khách tự lấy' USING ERRCODE = '23514';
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
  IF NEW.status = 'CONFIRMED' AND OLD.status = 'DRAFT' THEN
    SELECT count(*), COALESCE(sum(CASE WHEN price_per_kg IS NOT NULL THEN (price_per_kg * ordered_g + 500) / 1000
                                       ELSE price_per_unit * ordered_units END), 0)
      INTO n, sub FROM core.wholesale_order_lines WHERE order_id = NEW.id;
    IF n = 0 THEN
      RAISE EXCEPTION 'wholesale_orders: đơn chưa có dòng hàng' USING ERRCODE = '23514';
    END IF;
    IF NEW.estimated_total IS DISTINCT FROM core.wholesale_total(sub, NEW.discount_bps, NEW.discount_amount, NEW.shipping_fee, NEW.packing_fee) THEN
      RAISE EXCEPTION 'wholesale_orders: tiền dự kiến không khớp dòng hàng' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF (NEW.actual_total IS DISTINCT FROM OLD.actual_total OR NEW.actual_subtotal IS DISTINCT FROM OLD.actual_subtotal)
     AND NOT (NEW.status = 'READY' AND OLD.status = 'PICKING')
     AND NOT (OLD.status = 'READY' AND NEW.status = 'PICKING' AND NEW.actual_total IS NULL AND NEW.actual_subtotal IS NULL) THEN
    RAISE EXCEPTION 'wholesale_orders: tiền thực chỉ chốt lúc soạn xong' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'READY' AND OLD.status = 'PICKING' THEN
    -- T14: mọi dòng đã cân; số thực = Σ lô soạn; tạm tính = Σ thành tiền (thành tiền dòng có CHECK theo giá × cân)
    SELECT count(*) FILTER (WHERE l.actual_g IS NULL
             OR l.actual_g <> COALESCE(p.g, 0) OR l.actual_units <> COALESCE(p.u, 0)),
           COALESCE(sum(l.amount), 0)
      INTO bad, sub
      FROM core.wholesale_order_lines l
      LEFT JOIN (SELECT line_id, sum(qty_g)::bigint AS g, sum(qty_units)::bigint AS u FROM core.wholesale_order_picks
                  WHERE order_id = NEW.id GROUP BY line_id) p ON p.line_id = l.id
     WHERE l.order_id = NEW.id;
    IF bad > 0 THEN
      RAISE EXCEPTION 'wholesale_orders: còn dòng chưa cân / số thực khác tổng lô soạn' USING ERRCODE = '23514';
    END IF;
    IF NEW.actual_subtotal IS DISTINCT FROM sub
       OR NEW.actual_total IS DISTINCT FROM core.wholesale_total(sub, NEW.discount_bps, NEW.discount_amount, NEW.shipping_fee, NEW.packing_fee) THEN
      RAISE EXCEPTION 'wholesale_orders: tiền thực không khớp số cân' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF (NEW.credit_override_by IS DISTINCT FROM OLD.credit_override_by OR NEW.credit_override_reason IS DISTINCT FROM OLD.credit_override_reason)
     AND NOT (OLD.status = 'DRAFT' AND NEW.status IN ('DRAFT', 'CONFIRMED')) THEN
    RAISE EXCEPTION 'wholesale_orders: xác nhận vượt hạn mức chỉ ghi ở đơn tạm / lúc xác nhận' USING ERRCODE = '23514';
  END IF;
  -- người thực hiện chỉ ghi đúng lúc chuyển bước; giao thất bại (DELIVERING → READY) xóa người / mốc xuất — lý do giao thất
  -- bại ghi ở nhật ký (tầng dịch vụ)
  IF NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by AND NOT (NEW.status = 'CONFIRMED' AND OLD.status = 'DRAFT') THEN
    RAISE EXCEPTION 'wholesale_orders: người xác nhận chỉ ghi lúc xác nhận' USING ERRCODE = '23514';
  END IF;
  IF NEW.picking_by IS DISTINCT FROM OLD.picking_by AND NOT (NEW.status = 'PICKING' AND OLD.status = 'CONFIRMED') THEN
    RAISE EXCEPTION 'wholesale_orders: người soạn chỉ ghi lúc bắt đầu soạn' USING ERRCODE = '23514';
  END IF;
  IF NEW.ready_by IS DISTINCT FROM OLD.ready_by AND NOT (NEW.status = 'READY' AND OLD.status = 'PICKING')
     AND NOT (OLD.status = 'READY' AND NEW.status = 'PICKING' AND NEW.ready_by IS NULL) THEN
    RAISE EXCEPTION 'wholesale_orders: người chốt soạn chỉ ghi lúc soạn xong' USING ERRCODE = '23514';
  END IF;
  IF NEW.dispatched_by IS DISTINCT FROM OLD.dispatched_by
     AND NOT (OLD.status = 'READY' AND NEW.status NOT IN ('READY', 'CANCELLED', 'PICKING'))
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
  IF NEW.status = 'PICKING' AND OLD.status = 'READY' THEN NEW.ready_at := NULL; END IF;
  IF OLD.status = 'READY' AND NEW.status NOT IN ('READY', 'CANCELLED', 'PICKING') THEN NEW.dispatched_at := now(); END IF;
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
