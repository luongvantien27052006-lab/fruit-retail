-- CP06 lát 6 — việc chuyển tiếp CP05 §8: đảo khoản chi phí nhập đã phân bổ, sửa giá lô đã bán tách phần chênh, chi phí
-- nhập không hoàn của hàng trả. Lõi tính ở dịch vụ (`cost-posting.ts`); ở đây là ràng buộc dữ liệu.

-- ── 1. Khoản chi phí đảo: số tiền âm = −khoản gốc, cùng phiếu / loại; mỗi khoản gốc đảo tối đa một lần ──
ALTER TABLE core.landed_cost_entries ADD COLUMN reversal_of_id UUID;
ALTER TABLE core.landed_cost_entries
  ADD CONSTRAINT landed_cost_entries_reversal_of_id_fkey FOREIGN KEY (reversal_of_id)
    REFERENCES core.landed_cost_entries (id) ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX landed_cost_entries_reversal_of_id_key ON core.landed_cost_entries (reversal_of_id);
ALTER TABLE core.landed_cost_entries DROP CONSTRAINT landed_cost_entries_amount;
ALTER TABLE core.landed_cost_entries
  ADD CONSTRAINT landed_cost_entries_amount CHECK (
    (reversal_of_id IS NULL AND amount BETWEEN 1 AND 1000000000000)
    OR (reversal_of_id IS NOT NULL AND amount BETWEEN -1000000000000 AND -1));
ALTER TABLE core.landed_cost_allocations DROP CONSTRAINT landed_cost_allocations_amount;
ALTER TABLE core.landed_cost_allocations
  ADD CONSTRAINT landed_cost_allocations_amount CHECK (amount BETWEEN -1000000000000 AND 1000000000000);

CREATE OR REPLACE FUNCTION core.landed_cost_reversal_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE o core.landed_cost_entries%ROWTYPE; st core."DocumentStatus"; rev uuid; orig bigint;
BEGIN
  IF TG_TABLE_NAME = 'landed_cost_entries' THEN
    IF TG_OP = 'UPDATE' AND NEW.reversal_of_id IS DISTINCT FROM OLD.reversal_of_id THEN
      RAISE EXCEPTION 'landed_cost_entries: không đổi khoản gốc của khoản đảo' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' AND NEW.reversal_of_id IS NOT NULL THEN
      SELECT * INTO o FROM core.landed_cost_entries WHERE id = NEW.reversal_of_id;
      SELECT status INTO st FROM core.goods_receipts WHERE id = NEW.receipt_id;
      IF NOT FOUND OR o.reversal_of_id IS NOT NULL OR o.allocated_at IS NULL OR o.receipt_id <> NEW.receipt_id
         OR o.type_code <> NEW.type_code OR o.method <> NEW.method OR o.payer <> NEW.payer OR NEW.amount <> -o.amount
         OR st IS DISTINCT FROM 'COMPLETED' THEN
        RAISE EXCEPTION 'landed_cost_entries: khoản đảo không khớp khoản gốc (đã phân bổ, cùng phiếu đã hoàn thành)'
          USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  -- phần phân bổ: khoản đảo ⇒ đúng −phần gốc của cùng lô; khoản thường ⇒ không âm
  SELECT reversal_of_id INTO rev FROM core.landed_cost_entries WHERE id = NEW.entry_id;
  IF rev IS NULL THEN
    IF NEW.amount < 0 THEN
      RAISE EXCEPTION 'landed_cost_allocations: phần phân bổ âm chỉ dành cho khoản đảo' USING ERRCODE = '23514';
    END IF;
  ELSE
    SELECT amount INTO orig FROM core.landed_cost_allocations WHERE entry_id = rev AND batch_id = NEW.batch_id;
    IF NOT FOUND OR NEW.amount <> -orig THEN
      RAISE EXCEPTION 'landed_cost_allocations: phần của khoản đảo phải bằng −phần gốc của cùng lô' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER landed_cost_reversal_guard BEFORE INSERT OR UPDATE ON core.landed_cost_entries
  FOR EACH ROW EXECUTE FUNCTION core.landed_cost_reversal_guard();
CREATE TRIGGER landed_cost_reversal_guard BEFORE INSERT ON core.landed_cost_allocations
  FOR EACH ROW EXECUTE FUNCTION core.landed_cost_reversal_guard();

-- khoản đảo phải được phân bổ ngay trong cùng transaction (không để khoản đảo "rỗng" chiếm chỗ đảo của khoản gốc)
CREATE OR REPLACE FUNCTION core.landed_cost_reversal_allocated() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM core.landed_cost_entries WHERE id = NEW.id AND allocated_at IS NULL) THEN
    RAISE EXCEPTION 'landed_cost_entries: khoản đảo phải phân bổ trong cùng transaction' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER landed_cost_reversal_allocated AFTER INSERT ON core.landed_cost_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.reversal_of_id IS NOT NULL)
  EXECUTE FUNCTION core.landed_cost_reversal_allocated();

-- ── 2. Sổ kho: COST_EXPENSE chỉ có tiền (như COST_ADJUST) ──
ALTER TABLE core.stock_movements DROP CONSTRAINT stock_movements_sign;
ALTER TABLE core.stock_movements
  ADD CONSTRAINT stock_movements_sign CHECK (
    CASE
      WHEN movement_type IN ('COST_ADJUST', 'COST_EXPENSE') THEN
        qty_g = 0 AND qty_units = 0 AND cost_amount IS NOT NULL AND cost_amount <> 0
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

-- ── 3. Sửa giá nhập / chi phí nhập của lô đã có giá: phải kèm điều chỉnh giá vốn trong sổ kho (COST_ADJUST hoặc
--      COST_EXPENSE — có thể nằm trọn ở phần đã bán khi lô đã hết) ──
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
  IF OLD.invoice_amount IS NOT NULL
     AND (NEW.invoice_amount IS DISTINCT FROM OLD.invoice_amount OR NEW.landed_extra_amount <> OLD.landed_extra_amount)
     AND NOT EXISTS (SELECT 1 FROM core.stock_movements
                      WHERE batch_id = NEW.id AND movement_type IN ('COST_ADJUST', 'COST_EXPENSE') AND created_at = now()) THEN
    RAISE EXCEPTION 'inventory_batches: sửa giá / chi phí nhập của lô đã có giá phải ghi điều chỉnh giá vốn vào sổ kho'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
