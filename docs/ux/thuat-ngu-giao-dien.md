# Thuật ngữ giao diện — không viết tắt (Tiến quyết 2026-11-30)

Áp cho MỌI chữ người dùng nhìn thấy: web quản lý, app nhân viên / khách, thông báo lỗi API trả về, cột file Excel mẫu /
file xuất, tem, phiếu in. **Không áp** cho tên biến, mã trong code, tên cột cơ sở dữ liệu, mã API, mã lỗi (`code`).

| Viết tắt / thuật ngữ kỹ thuật | Ghi trên giao diện |
|---|---|
| SKU | **mặt hàng** (mã SKU → "mã mặt hàng", tên SKU → "tên mặt hàng") |
| PLU | **mã cân** (mã 5 số của mặt hàng trên máy cân in tem) |
| NCC | **nhà cung cấp** |
| POS | **máy bán hàng** (tại quầy) |
| SĐT | **số điện thoại** |
| STK | **số tài khoản** |
| 2FA | **xác thực hai lớp** |
| OTP | **mã xác minh** |
| PIN | **mã số cá nhân** |
| EAN-13 | **mã vạch 13 số** |
| CSV | **tệp văn bản (mở được bằng Excel)** |
| URL / link | **đường dẫn** |
| vd | **ví dụ** |
| App | **ứng dụng** |
| ‱ (bps) | **phần vạn** |
| g (trong nhãn ô nhập) | **gam** |
| Mã kiểu bán (`WEIGHT`, `PIECE_FIXED`…) | tên tiếng Việt (Bán cân, Theo cái/quả giá cố định…) |

Giữ nguyên (tên riêng / đơn vị đo phổ thông, không phải viết tắt cần giải thích): **Excel**, **Authenticator** (tên
ứng dụng), **mã QR**, **A4** (khổ giấy), **đ** (đồng) và **kg** khi ghi kèm giá (ví dụ "52.000đ/kg" — cách ghi giá quen
thuộc trên tem và bảng giá). Đổi thì sửa bảng này trước.

Cú pháp kỹ thuật bắt buộc nhập đúng (ví dụ mẫu quy tắc mã vạch `20{PLU:5}{W:5}{C}`) giữ nguyên, nhưng nhãn bên cạnh phải
giải thích bằng lời.
