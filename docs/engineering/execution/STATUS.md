# STATUS — Tracker checkpoint (một người ghi: phiên điều phối)

Trạng thái: `CHƯA MỞ` → `ĐANG LÀM` → `CHỜ REVIEW` → `ĐẠT` (hoặc `CHẶN` + lý do + người gỡ).

| CP | Tên | Trạng thái | Ghi chú |
|---|---|---|---|
| CP00 | Chuẩn hóa quy trình `.claude` | ĐẠT | Tiến xác nhận 2026-11-17; review agent NOT RUN (chạy ở đầu CP01) — `checkpoints/CP00.md` |
| CP01 | Quyết định kiến trúc & hợp đồng | ĐẠT | Tiến xác nhận 2026-11-17 sau review agent — `checkpoints/CP01.md` |
| CP02 | Khung dự án & hạ tầng | CHẶN | Local xong, CI develop xanh, lát 9–10 merge (9cbb196). CHẶN: diễn tập khôi phục trên hạ tầng thật, staging HTTPS, giám sát (VPS, domain, S3 khác nhà cung cấp, Sentry, Telegram) — người gỡ: Tiến. Tiến quyết 2026-11-24 tạm bỏ qua để làm CP03 — `checkpoints/CP02.md` |
| CP03 | Nền tảng: auth, quyền, audit, outbox, file | ĐẠT | Kế hoạch con 10 lát Tiến duyệt; lát 1 (schema nền) và lát 2 (khung request) SẠCH sau 4 vòng agent mỗi lát; lát 3 (auth Master/Viewer) SẠCH sau 4 vòng agent; lát 4 (auth nhân viên POS + thiết bị, mã ghi danh NC-20) SẠCH sau 2 vòng agent; lát 5 (OTP khách + giới hạn tần suất) SẠCH sau 2 vòng agent; lát 6 (RBAC theo phạm vi + cô lập Viewer) SẠCH sau 3 vòng agent; lát 7 (outbox relay + file S3) SẠCH sau 3 vòng agent; NC-19 + NC-21 Tiến đã quyết (migration 0004); lát 8a (API quản trị) SẠCH sau 3 vòng; NC-22 SẠCH sau 2 vòng; lát 8b (admin web BFF, ADR-027) SẠCH sau 3 vòng security + 2 vòng react; lát 9 (staff app Flutter, ADR-028) SẠCH sau 4 vòng flutter, chạy thật trên Windows; lát 10 (cổng): Redis ACL (ADR-029), khóa theo nguồn (NC-23/NC-25, ADR-030); review tổng SẠCH (security lần 5, code lần 4, client lần 3) — **Tiến xác nhận ĐẠT 2026-11-27** — `checkpoints/CP03.md` |
| CP04 | Danh mục, đơn vị tính, giá | ĐANG LÀM | 8/8 lát xong, review tổng SẠCH (2026-11-28); còn mục cổng "nạp danh mục thật ≥ 20 SKU" — chờ file của Tiến (runbook-nap-danh-muc.md) — `checkpoints/CP04.md` |
| CP05 | Mua hàng & lô | **XONG** 2026-12-02 | Review tổng SẠCH; T27, T29, T31 covered; thêm máy tính bảng ở kho tổng (NC-42); việc mở chuyển CP06 ở `checkpoints/CP05.md` §8 — `checkpoints/CP05.md` |
| CP06 | Sổ kho: điều chuyển, kiểm kê, hủy, dùng nội bộ | **XONG** 2026-12-09 | Review tổng 3 nhóm SẠCH; T20, T21, T22, T28, T30 covered; lệnh đối soát là lệnh nghiệm thu module kho. Chờ Tiến: chống dò tồn sổ trước khi kiểm mù (hướng a / b / c) — `checkpoints/CP06.md` §5 |
| CP07 | POS lõi: bán, cân, tem cân, in | CHƯA MỞ | Cần thiết bị mẫu |
| CP08 | POS thanh toán SePay, ca, đóng ngày | CHƯA MỞ | Cần BIDV DN + SePay |
| CP09 | POS offline, đổi–trả, nhiều nhân viên, sổ quỹ | CHƯA MỞ | |
| CP10 | Báo cáo realtime & trang Master | CHƯA MỞ | NC-24: báo cáo bất thường hủy/hoàn trên NV do cửa hàng trưởng tạo/đặt PIN; cảnh báo `LOCKED_GLOBAL` và BAD_CREDENTIALS dồn dập theo nhân viên (ADR-030) |
| CP11 | ★ PILOT cửa hàng đầu tiên | CHƯA MỞ | |
| CP12 | Admin Chỉ Xem & phát hành báo cáo | CHƯA MỞ | |
| CP13 | Vùng giao, mặt hàng đẩy, thông báo | CHƯA MỞ | Cần Firebase, Play Console, key bản đồ |
| CP14 | App người dùng & đơn app | CHƯA MỞ | **Chặn trước khi bật SMS OTP thật (ADR-023 L2):** device attestation (Play Integrity / App Attest) hoặc CAPTCHA khi lượng gửi bất thường, cảnh báo 50–80% trần gửi, hạn mức riêng cho thiết bị đã xác minh — nếu không, ~7 khối IPv6 /48 hoặc ~67 IPv4 làm cạn trần 2000/giờ (DoS đăng nhập khách, tới 20.000 SMS/ngày) |
| CP15 | Giao hàng: shipper, Ahamove, COD | CHƯA MỞ | Cần Ahamove API key STG |
| CP16 | Đơn bán sỉ & công nợ | ĐANG LÀM (mở 2026-12-09, `checkpoints/CP16.md`) | **NC-30 (Tiến 2026-11-30): làm NGAY SAU CP06** (bán sỉ là kênh chính); giai đoạn đầu cân thực nhập tay, thu tiền ghi tay, giao shipper nhà / khách tự lấy — SePay VA bổ sung ở CP08, Ahamove ở CP15. Cần Tiến: danh sách khách sỉ, nhóm giá sỉ, công nợ đầu kỳ |
| CP17 | Độ chín, giảm giá lô, sơ chế, giỏ quà | CHƯA MỞ | |
| CP18 | Đặt hàng nhập & bổ sung hàng | CHƯA MỞ | |
| CP19 | Gia cố & mở rộng toàn chuỗi | CHƯA MỞ | |

## Thứ tự ưu tiên (NC-30, Tiến duyệt 2026-11-30)

Mô hình kinh doanh: bán sỉ cho siêu thị / quán nhỏ là chính, cửa hàng riêng là phụ, app chỉ để thông báo / đẩy hàng nhanh.
Thứ tự làm: CP04 (chờ danh mục thật) → CP05 → CP06 → **CP16** → CP07 → CP08 → CP09 → CP10 → CP11 → CP12 → CP13 → CP14 (thu
gọn: nhận thông báo + đặt nhanh hàng đẩy) → CP15 → CP17 → CP18 → CP19. Tiến cho phép tự chuyển lát / checkpoint khi review
agent SẠCH, không cần hỏi; khi chưa chắc thì tự tra tài liệu ngoài và báo lại sau. Quy tắc giao diện: không viết tắt
(docs/ux/thuat-ngu-giao-dien.md).
