-- CP06 lát 6: loại phát sinh mới — phải ở migration riêng (giá trị enum mới chỉ dùng được sau khi transaction thêm nó
-- đã commit; bộ chạy bọc mỗi migration trong một transaction).
-- COST_EXPENSE: giá trị rời khỏi tồn kho, không còn gắn với hàng trên kệ (khối lượng 0): phần chênh giá / chi phí nhập
-- thuộc hàng đã bán / xuất (vào giá vốn ngày ghi nhận) hoặc chi phí nhập không được hoàn của hàng trả nhà cung cấp (vào chi
-- phí). Giá trị tồn của (vị trí, lô) = Σ giá vốn các phát sinh KHÁC COST_EXPENSE.
ALTER TYPE core."MovementType" ADD VALUE 'COST_EXPENSE';
