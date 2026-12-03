import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:image_picker/image_picker.dart';

import 'api_client.dart';

/// Một ảnh vừa chụp trên máy (chưa tải lên).
class CapturedPhoto {
  CapturedPhoto(this.bytes, this.capturedAt, {this.mime = 'image/jpeg'});
  final Uint8List bytes;
  final String mime;

  /// giờ máy lúc chụp xong — máy chủ đối chiếu với lúc xin tải lên (ảnh bằng chứng phải chụp ngay trước khi tải)
  final DateTime capturedAt;
}

/// Chụp một ảnh bằng camera; null ⇒ người dùng bỏ chụp. Thay được trong test.
typedef PhotoCapture = Future<CapturedPhoto?> Function();

/// Máy không có camera dùng được cho ứng dụng (máy tính quầy Windows) ⇒ báo, không cho chọn ảnh có sẵn.
class CameraUnavailable implements Exception {
  @override
  String toString() =>
      'Máy này không chụp ảnh được — dùng máy tính bảng của cửa hàng / kho';
}

/// Chụp bằng camera (KHÔNG chọn từ thư viện ảnh — ảnh bằng chứng phải chụp trực tiếp, ADR-014). Thu nhỏ cạnh dài
/// 1600 điểm ảnh, nén JPEG ⇒ dưới giới hạn 5 megabyte của máy chủ.
Future<CapturedPhoto?> cameraCapture() async {
  final p = ImagePicker();
  if (!p.supportsImageSource(ImageSource.camera)) throw CameraUnavailable();
  final x = await p.pickImage(
    source: ImageSource.camera,
    maxWidth: 1600,
    maxHeight: 1600,
    imageQuality: 80,
    requestFullMetadata: false,
  );
  if (x == null) return null;
  return CapturedPhoto(await x.readAsBytes(), DateTime.now());
}

/// giới hạn của máy chủ cho ảnh chứng từ (files.service.ts)
const maxPhotoBytes = 5 * 1024 * 1024;

/// JPEG bắt đầu bằng FF D8 FF — ảnh từ camera đã nén bằng `imageQuality` luôn là JPEG
bool isJpeg(Uint8List b) =>
    b.length > 3 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF;

/// Tải ảnh lên theo hai bước (§3.5): xin chỗ tải (khai kích thước + mã băm + nguồn CAMERA + giờ chụp) ⇒ PUT thẳng lên kho
/// file ⇒ báo hoàn tất (máy chủ tải lại, đối chiếu mã băm). Trả mã file để gắn vào chứng từ.
Future<String> uploadPhoto({
  required ApiClient api,
  required Future<Map<String, dynamic>> Function(
    String method,
    String path, [
    Object? body,
  ])
  call,
  required CapturedPhoto photo,
  String kind = 'PHOTO_SPOILAGE',
}) async {
  final b = photo.bytes;
  if (!isJpeg(b)) {
    throw ApiException(
      0,
      'INVALID_REQUEST',
      'Ảnh chụp không đúng định dạng ảnh — chụp lại',
    );
  }
  if (b.length > maxPhotoBytes) {
    throw ApiException(0, 'INVALID_REQUEST', 'Ảnh quá 5 megabyte — chụp lại');
  }
  final hash = await Sha256().hash(b);
  final hex = hash.bytes.map((x) => x.toRadixString(16).padLeft(2, '0')).join();
  final p = await call('POST', '/files/presign', {
    'kind': kind,
    'mime': photo.mime,
    'bytes': b.length,
    'sha256': hex,
    'capture_source': 'CAMERA',
    'captured_at': photo.capturedAt.toUtc().toIso8601String(),
  });
  final headers = <String, String>{
    for (final e in ((p['headers'] as Map?) ?? const {}).entries)
      e.key.toString(): e.value.toString(),
  };
  await api.putSigned(p['upload_url'] as String, headers, b);
  final id = p['id'] as String;
  final done = await call(
    'POST',
    '/files/$id/complete',
    const <String, Object>{},
  );
  // máy chủ đối chiếu lại kích thước / mã băm / định dạng — lệch ⇒ REJECTED (vẫn trả 200)
  if (done['status'] != 'READY') {
    throw ApiException(
      0,
      'UPLOAD_REJECTED',
      'Máy chủ không nhận ảnh vừa tải (ảnh hỏng khi truyền) — chụp lại',
    );
  }
  return id;
}
