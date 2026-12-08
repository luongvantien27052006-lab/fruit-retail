import 'package:flutter/material.dart';

import '../app_controller.dart';
import '../core/api_client.dart';
import '../core/photo.dart';
import '../receiving/receiving.dart';

export '../receiving/receiving.dart' show ReceivingApi, grams;

/// "1,5 kg", "12 đơn vị", "1,5 kg / 12 đơn vị"; không có lượng ⇒ "—"
String qty(num? g, num? u) {
  final parts = [
    if ((g ?? 0) > 0) grams(g),
    if ((u ?? 0) > 0) '${u!.toInt()} đơn vị',
  ];
  return parts.isEmpty ? '—' : parts.join(' / ');
}

/// tồn sổ có thể âm tạm thời (bán trước khi nhập) ⇒ "âm 200 gam"; cả hai bằng 0 ⇒ "0"
String bookText(num? g, num? u) {
  String part(num v, String Function(num) f) =>
      v < 0 ? 'âm ${f(v.abs())}' : f(v);
  final parts = [
    if ((g ?? 0) != 0) part(g!, grams),
    if ((u ?? 0) != 0) part(u!, (v) => '${v.toInt()} đơn vị'),
  ];
  return parts.isEmpty ? '0' : parts.join(' / ');
}

/// lệch = đếm − (sổ − hủy ngay): âm ⇒ "thiếu", dương ⇒ "thừa"; không lệch ⇒ "không lệch"
String varianceText(num? g, num? u) {
  String part(num v, String s) => '${v < 0 ? 'thiếu' : 'thừa'} $s';
  final parts = [
    if ((g ?? 0) != 0) part(g!, grams(g.abs())),
    if ((u ?? 0) != 0) part(u!, '${u.abs().toInt()} đơn vị'),
  ];
  return parts.isEmpty ? 'không lệch' : parts.join(', ');
}

/// "2026-12-05" ⇒ "05/12/2026"
String viDay(Object? d) {
  if (d is! String || d.length < 10) return '—';
  return '${d.substring(8, 10)}/${d.substring(5, 7)}/${d.substring(0, 4)}';
}

String locName(Object? l) {
  if (l is! Map) return '—';
  return '${l['code']} — ${l['name']}';
}

/// số nguyên không âm trong ô nhập (cho phép dấu chấm phân cách hàng nghìn đúng dạng: "2.950", "1.250.000"); trống ⇒ null;
/// sai (kể cả "1.5" — không đoán là 15 hay 1,5) ⇒ ném FormatException
int? intField(TextEditingController t) {
  var s = t.text.trim().replaceAll(' ', '');
  if (RegExp(r'^\d{1,3}(\.\d{3})+$').hasMatch(s)) s = s.replaceAll('.', '');
  if (s.isEmpty) return null;
  final v = RegExp(r'^\d+$').hasMatch(s) ? int.tryParse(s) : null;
  if (v == null) {
    throw const FormatException(
      'Khối lượng / số đơn vị chỉ ghi số nguyên không âm',
    );
  }
  return v;
}

/// Chụp ⇒ tải lên ⇒ trả mã file (null khi người dùng bỏ chụp). Lỗi camera / tải ⇒ ApiException có thông điệp tiếng Việt.
Future<String?> captureAndUpload(
  AppController c,
  ReceivingApi api, {
  String kind = 'PHOTO_SPOILAGE',
}) async {
  CapturedPhoto? p;
  try {
    p = await c.capture();
  } on CameraUnavailable catch (e) {
    throw ApiException(0, 'CAMERA_UNAVAILABLE', e.toString());
  } catch (_) {
    throw ApiException(
      0,
      'CAMERA_UNAVAILABLE',
      'Không mở được camera — cho phép ứng dụng dùng camera rồi thử lại',
    );
  }
  if (p == null) return null;
  return uploadPhoto(api: c.api, call: api.call, photo: p, kind: kind);
}

/// Cột cuộn được, dựng HẾT nội dung ngay (danh sách ngắn): máy tính bảng xoay ngang vẫn tới được nút cuối.
class PageScroll extends StatelessWidget {
  const PageScroll({super.key, required this.children});
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => SingleChildScrollView(
    padding: const EdgeInsets.all(16),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: children,
    ),
  );
}

/// Dòng báo lỗi / báo xong dùng chung (khóa để test tìm).
class Messages extends StatelessWidget {
  const Messages({super.key, required this.prefix, this.error, this.notice});
  final String prefix;
  final String? error;
  final String? notice;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      if (error != null)
        Text(
          error!,
          key: Key('${prefix}_error'),
          style: TextStyle(color: Theme.of(context).colorScheme.error),
        ),
      if (notice != null) Text(notice!, key: Key('${prefix}_notice')),
    ],
  );
}

/// Hỏi lại trước thao tác không quay lại được.
Future<bool> confirm(
  BuildContext context, {
  required String title,
  required String body,
  required String yes,
  required String keyPrefix,
}) async =>
    await showDialog<bool>(
      context: context,
      builder: (d) => AlertDialog(
        title: Text(title),
        content: Text(body),
        actions: [
          TextButton(
            key: Key('${keyPrefix}_no'),
            onPressed: () => Navigator.of(d).pop(false),
            child: const Text('Chưa'),
          ),
          FilledButton(
            key: Key('${keyPrefix}_yes'),
            onPressed: () => Navigator.of(d).pop(true),
            child: Text(yes),
          ),
        ],
      ),
    ) ==
    true;

/// Trạng thái chung của màn một chứng từ: tải, thao tác ghi chặn bấm đúp, xung đột phiên bản ⇒ tải lại rồi báo.
abstract class DocState<W extends StatefulWidget> extends State<W> {
  AppController get c;
  late final api = ReceivingApi(c);
  Map<String, dynamic>? doc;
  bool busy = false;
  String? error;
  String? notice;

  Future<Map<String, dynamic>> fetch();

  /// gọi sau mỗi lần nhận chứng từ mới (dọn ô nhập của trạng thái cũ)
  void onDoc(Map<String, dynamic> d) {}

  @override
  void initState() {
    super.initState();
    load();
  }

  Future<void> load() async {
    try {
      final d = await fetch();
      if (mounted) {
        setState(() {
          doc = d;
          error = null;
          onDoc(d);
        });
      }
    } on ApiException catch (e) {
      if (mounted) setState(() => error = e.message);
    } catch (_) {
      if (mounted) setState(() => error = 'Không đọc được phiếu — thử lại');
    }
  }

  /// `fn` trả chứng từ mới (hoặc null khi bỏ ngang, ví dụ người dùng bỏ chụp); `done` là lời báo khi xong
  Future<void> act(
    Future<Map<String, dynamic>?> Function() fn,
    String done,
  ) async {
    if (busy) return;
    setState(() {
      busy = true;
      error = null;
      notice = null;
    });
    try {
      final d = await fn();
      if (mounted && d != null) {
        setState(() {
          doc = d;
          notice = done;
          onDoc(d);
        });
      }
    } on ApiException catch (e) {
      final conflict = e.code == 'VERSION_CONFLICT';
      if (conflict) await load();
      if (mounted) {
        setState(
          () => error = conflict
              ? '${e.message} — đã tải lại phiếu, kiểm rồi làm lại'
              : e.message,
        );
      }
    } on FormatException catch (e) {
      if (mounted) setState(() => error = e.message);
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  /// màn chờ / lỗi tải lần đầu
  Widget loading(String prefix) => Center(
    child: error != null
        ? Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(error!, key: Key('${prefix}_error')),
              TextButton(
                key: Key('${prefix}_retry'),
                onPressed: load,
                child: const Text('Thử lại'),
              ),
            ],
          )
        : const CircularProgressIndicator(),
  );
}
