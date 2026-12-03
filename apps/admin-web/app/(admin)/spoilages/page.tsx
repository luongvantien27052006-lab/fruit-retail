import { StockLogPage } from '../../../components/StockLogPage';
import { SPOILAGE_REASON_VI } from '../../../lib/client/inventory';

/** CP06 lát 7 — phiếu hủy hàng (§5.9, T22): duyệt / trả về / hủy; lập phiếu trên ứng dụng nhân viên (bắt buộc ảnh chụp) */
export default function SpoilagesPage() {
  return (
    <StockLogPage
      kind={{
        base: '/api/admin/spoilages',
        title: 'Hủy hàng',
        noun: 'phiếu hủy',
        reasonLabel: 'Lý do hủy',
        reasons: SPOILAGE_REASON_VI,
        canCreate: false,
        reasonField: 'reason_code',
        convertReason: 'SUPPLIER_DEFECT',
        intro:
          'Phiếu hủy lập trên ứng dụng nhân viên (bắt buộc ảnh chụp trực tiếp). Ở đây: xem ảnh, duyệt hoặc trả về phiếu chờ duyệt (người duyệt khác người tạo, theo hạn mức), hủy phiếu đã hoàn thành (chỉ Master Admin — hàng quay lại tồn).',
      }}
    />
  );
}
