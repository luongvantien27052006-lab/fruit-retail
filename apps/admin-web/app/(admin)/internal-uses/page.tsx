import { StockLogPage } from '../../../components/StockLogPage';
import { INTERNAL_USE_PURPOSE_VI } from '../../../lib/client/inventory';

/** CP06 lát 7 — phiếu xuất dùng nội bộ (§21.3.4): lập, gửi, duyệt / trả về, hủy (Master) */
export default function InternalUsesPage() {
  return (
    <StockLogPage
      kind={{
        base: '/api/admin/internal-uses',
        title: 'Dùng nội bộ',
        noun: 'phiếu dùng nội bộ',
        reasonLabel: 'Mục đích',
        reasons: INTERNAL_USE_PURPOSE_VI,
        canCreate: true,
        reasonField: 'purpose',
        intro:
          'Hàng xuất trưng bày, biếu tặng, nhân viên dùng, làm mẫu — báo cáo riêng, không tính vào hao hụt. Biếu tặng / nhân viên dùng cần ghi người nhận; mục đích "Khác" cần ghi chú. Người tạo gửi duyệt; người khác duyệt theo hạn mức.',
      }}
    />
  );
}
