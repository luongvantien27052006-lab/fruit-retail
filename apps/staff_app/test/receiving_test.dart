import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:staff_app/app_controller.dart';
import 'package:staff_app/core/api_client.dart';
import 'package:staff_app/core/device_identity.dart';
import 'package:staff_app/core/photo.dart';
import 'package:staff_app/main.dart';
import 'package:staff_app/receiving/receiving.dart';

import 'fake_api.dart';

/// API phiếu nhận giả (đủ cho màn máy tính bảng): tạo phiếu, thêm / xóa dòng (tịnh = cả bì − thùng × bì), hoàn thành tạo lô.
class FakeReceiving {
  final requests = <String>[];
  Map<String, dynamic>? receipt;
  int version = 0;
  int seq = 0;
  bool conflictOnce = false;
  final presigns = <Map<String, dynamic>>[];
  final photos = <Map<String, dynamic>>[];
  int fileSeq = 0;

  http.Response ok(Object b) => http.Response(
    jsonEncode(b),
    200,
    headers: {'content-type': 'application/json; charset=utf-8'},
  );
  http.Response err(int s, String code, String msg) => http.Response(
    jsonEncode({'code': code, 'message': msg}),
    s,
    headers: {'content-type': 'application/json; charset=utf-8'},
  );

  Map<String, dynamic> wire() => {...receipt!, 'version': version};
  Map<String, dynamic> detail() => {...wire(), 'photos': photos};

  Future<http.Response?> handle(
    http.Request req,
    Map<String, dynamic>? body,
  ) async {
    final p = req.url.path;
    requests.add('${req.method} $p');
    if (req.method == 'GET' && p == '/v1/admin/suppliers') {
      return ok({
        'items': [
          {
            'id': 'sup1',
            'code': 'N1',
            'name': 'Vườn nho Ninh Thuận',
            'archived_at': null,
          },
        ],
      });
    }
    if (req.method == 'GET' && p == '/v1/admin/locations') {
      expect(req.url.queryParameters['warehouse_id'], 'wh1');
      return ok({
        'items': [
          {
            'id': 'loc1',
            'code': 'LANH',
            'name': 'Kho lạnh',
            'type': 'COLD_ROOM',
          },
          {
            'id': 'loc2',
            'code': 'TRANSIT',
            'name': 'Đang vận chuyển',
            'type': 'IN_TRANSIT',
          },
        ],
      });
    }
    if (req.method == 'GET' && p == '/v1/admin/receipts') {
      return ok({'items': <Object>[], 'next_after': null});
    }
    if (req.method == 'GET' && p == '/v1/admin/container-types') {
      return ok({
        'items': [
          {
            'id': 'ct1',
            'code': 'T5',
            'name': 'Thùng 5 ki-lô-gam',
            'tare_g': 200,
          },
        ],
      });
    }
    if (req.method == 'GET' && p == '/v1/admin/skus') {
      return ok({
        'items': [
          {
            'id': 'sku1',
            'sku_code': 'NHO-01',
            'name': 'Nho xanh',
            'stock_base': 'GRAM',
            'archived_at': null,
          },
        ],
      });
    }
    if (req.method == 'POST' && p == '/v1/admin/receipts') {
      receipt = {
        'id': 'r1',
        'code': 'PN261202-1',
        'status': 'DRAFT',
        'supplier': {'id': 'sup1', 'code': 'N1', 'name': 'Vườn nho Ninh Thuận'},
        'location': {
          'id': body!['location_id'],
          'code': 'LANH',
          'name': 'Kho lạnh',
        },
        'lines': <Map<String, dynamic>>[],
      };
      return ok(wire());
    }
    if (receipt == null) return null;
    if (req.method == 'POST' && p == '/v1/files/presign') {
      presigns.add(body!);
      final id = 'f${++fileSeq}';
      return ok({
        'id': id,
        'upload_url': 'https://files.test/up/$id?sig=1',
        'method': 'PUT',
        'headers': {'Content-Type': body['mime']},
      });
    }
    if (req.method == 'POST' &&
        p.startsWith('/v1/files/') &&
        p.endsWith('/complete')) {
      return ok({'id': p.split('/')[3], 'status': 'READY'});
    }
    if (req.method == 'GET' && p == '/v1/admin/receipts/r1') {
      return ok(detail());
    }
    if (req.method == 'POST' && p == '/v1/admin/receipts/r1/photos') {
      if (body!['version'] != version) {
        return err(409, 'VERSION_CONFLICT', 'Phiếu vừa được người khác sửa');
      }
      photos.add({
        'file_id': body['file_id'],
        'line_id': null,
        'role': body['role'],
        'captured_at': '2026-12-09T08:00:00Z',
      });
      version++;
      return ok(detail());
    }
    if (req.method == 'POST' && p == '/v1/admin/receipts/r1/lines') {
      if (conflictOnce) {
        conflictOnce = false;
        version++;
        return err(409, 'VERSION_CONFLICT', 'Phiếu vừa được người khác sửa');
      }
      if (body!['version'] != version) {
        return err(409, 'VERSION_CONFLICT', 'Phiếu vừa được người khác sửa');
      }
      final l = body['line'] as Map<String, dynamic>;
      final tare = l['container_type_id'] == 'ct1' ? 200 : 0;
      final crates = l['containers'] as int? ?? 0;
      final gross = l['gross_g'] as int? ?? 0;
      final net = gross - crates * tare;
      final rej = l['rejected_g'] as int? ?? 0;
      (receipt!['lines'] as List).add({
        'id': 'l${++seq}',
        'line_no': seq,
        'sku': {
          'id': 'sku1',
          'sku_code': 'NHO-01',
          'name': 'Nho xanh',
          'sale_unit_type': 'WEIGHT',
        },
        'containers': crates,
        'container_tare_g': tare,
        'gross_g': gross,
        'net_g': net,
        'qc_result': l['qc_result'],
        'accepted_g': l['qc_result'] == 'FAIL' ? 0 : net - rej,
        'accepted_units': 0,
        'batch': null,
        'sent': l,
      });
      version++;
      return ok(wire());
    }
    if (req.method == 'DELETE' &&
        p.startsWith('/v1/admin/receipts/r1/lines/')) {
      final id = p.split('/').last;
      (receipt!['lines'] as List).removeWhere((x) => (x as Map)['id'] == id);
      version++;
      return ok(wire());
    }
    if (req.method == 'POST' && p == '/v1/admin/receipts/r1/complete') {
      receipt!['status'] = 'COMPLETED';
      var n = 0;
      for (final l
          in (receipt!['lines'] as List).cast<Map<String, dynamic>>()) {
        if (l['qc_result'] != 'FAIL') {
          l['batch'] = {
            'id': 'b${++n}',
            'code': 'B261202-$n',
            'status': 'PENDING_COST',
          };
        }
      }
      version++;
      return ok(wire());
    }
    return null;
  }
}

void main() {
  late FakeApi fake;
  late FakeReceiving rcv;
  late MemoryDeviceStore store;
  late Future<CapturedPhoto?> Function() capture;
  final jpeg = Uint8List.fromList([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 5]);

  setUp(() {
    fake = FakeApi()..warehouseId = 'wh1';
    rcv = FakeReceiving();
    fake.extra = rcv.handle;
    store = MemoryDeviceStore();
    capture = () async => CapturedPhoto(jpeg, DateTime.now());
  });

  /// máy tính bảng (Android) đã đăng ký + kích hoạt ⇒ đăng nhập ⇒ màn chính
  Future<AppController> home(WidgetTester t) async {
    t.view.physicalSize = const Size(1200, 2400);
    t.view.devicePixelRatio = 1.0;
    addTearDown(t.view.reset);
    final c = AppController(
      api: ApiClient(
        base: Uri.parse('http://localhost:8080'),
        client: fake.client(),
      ),
      store: store,
      platform: 'android',
      idleLock: const Duration(minutes: 5),
      capture: () => capture(),
    );
    await t.pumpWidget(StaffApp(controller: c));
    await c.init();
    await t.pumpAndSettle();
    await t.enterText(find.byKey(const Key('device_name')), 'Máy kho');
    await t.enterText(
      find.byKey(const Key('enrollment_code')),
      'abcd-efgh-2345',
    );
    await t.tap(find.byKey(const Key('register')));
    await t.pumpAndSettle();
    fake.deviceStatus = 'ACTIVE';
    await t.tap(find.byKey(const Key('to_pin')));
    await t.pumpAndSettle();
    await t.enterText(find.byKey(const Key('staff_code')), 'NV01');
    await t.enterText(find.byKey(const Key('pin')), '246813');
    await t.tap(find.byKey(const Key('login')));
    await t.pumpAndSettle();
    expect(find.byKey(const Key('greeting')), findsOneWidget);
    return c;
  }

  Future<void> choose(WidgetTester t, Key k, String label) async {
    await t.tap(find.byKey(k));
    await t.pumpAndSettle();
    await t.tap(find.text(label).last);
    await t.pumpAndSettle();
  }

  testWidgets(
    'máy kho: tạo phiếu ⇒ thêm 3 thùng cân 15.220 gam ⇒ tịnh 14,62 ki-lô-gam ⇒ hoàn thành ⇒ hiện mã lô',
    (t) async {
      final c = await home(t);
      expect(find.byKey(const Key('open_receiving')), findsOneWidget);
      await t.tap(find.byKey(const Key('open_receiving')));
      await t.pumpAndSettle();
      // vị trí "đang vận chuyển" không được chọn
      await t.tap(find.byKey(const Key('rcv_location')));
      await t.pumpAndSettle();
      expect(find.text('TRANSIT — Đang vận chuyển'), findsNothing);
      await t.tap(find.text('LANH — Kho lạnh').last);
      await t.pumpAndSettle();
      await choose(t, const Key('rcv_supplier'), 'N1 — Vườn nho Ninh Thuận');
      await t.enterText(find.byKey(const Key('rcv_invoice')), 'HD-01');
      await t.tap(find.byKey(const Key('rcv_create')));
      await t.pumpAndSettle();
      expect(find.text('Phiếu PN261202-1 — Phiếu tạm'), findsOneWidget);

      await t.enterText(find.byKey(const Key('rcv_sku_q')), 'nho');
      await t.tap(find.byKey(const Key('rcv_sku_search')));
      await t.pumpAndSettle();
      await choose(
        t,
        const Key('rcv_container_0'),
        'Thùng 5 ki-lô-gam — bì 200 gam',
      );
      await t.enterText(find.byKey(const Key('rcv_crates')), '3');
      await t.enterText(find.byKey(const Key('rcv_gross')), '15220');
      await t.ensureVisible(find.byKey(const Key('rcv_add')));
      await t.tap(find.byKey(const Key('rcv_add')));
      await t.pumpAndSettle();
      expect(find.text('Đã thêm dòng'), findsOneWidget);
      expect(find.textContaining('tịnh 14,62 ki-lô-gam'), findsOneWidget);
      // ô nhập trống lại sau khi thêm
      expect(
        t
            .widget<TextField>(find.byKey(const Key('rcv_gross')))
            .controller!
            .text,
        isEmpty,
      );
      // không gửi giá nhập từ máy kho
      final sent =
          ((rcv.receipt!['lines'] as List).first as Map)['sent'] as Map;
      expect(
        sent.keys.where((k) => k.toString().startsWith('invoice_price')),
        isEmpty,
      );

      await t.ensureVisible(find.byKey(const Key('rcv_complete')));
      await t.tap(find.byKey(const Key('rcv_complete')));
      await t.pumpAndSettle();
      // hỏi lại trước khi hoàn thành; bấm Chưa ⇒ không gửi
      await t.tap(find.byKey(const Key('rcv_complete_no')));
      await t.pumpAndSettle();
      expect(rcv.receipt!['status'], 'DRAFT');
      await t.tap(find.byKey(const Key('rcv_complete')));
      await t.pumpAndSettle();
      await t.tap(find.byKey(const Key('rcv_complete_yes')));
      await t.pumpAndSettle();
      expect(find.textContaining('Mã lô: B261202-1'), findsOneWidget);
      expect(find.text('Phiếu PN261202-1 — Hoàn thành'), findsOneWidget);
      expect(find.byKey(const Key('rcv_add')), findsNothing);
      await c.lock(); // dọn đồng hồ tự khóa trước khi test kết thúc
      await t.pumpAndSettle();
    },
  );

  testWidgets(
    'đạt một phần ghi loại ra; người khác vừa sửa ⇒ tải lại + báo; xóa dòng',
    (t) async {
      final c = await home(t);
      await t.tap(find.byKey(const Key('open_receiving')));
      await t.pumpAndSettle();
      await choose(t, const Key('rcv_supplier'), 'N1 — Vườn nho Ninh Thuận');
      await choose(t, const Key('rcv_location'), 'LANH — Kho lạnh');
      await t.tap(find.byKey(const Key('rcv_create')));
      await t.pumpAndSettle();
      await t.enterText(find.byKey(const Key('rcv_sku_q')), 'nho');
      await t.tap(find.byKey(const Key('rcv_sku_search')));
      await t.pumpAndSettle();
      await t.enterText(find.byKey(const Key('rcv_gross')), '10000');
      await choose(t, const Key('rcv_qc_0'), 'Đạt một phần');
      await t.enterText(find.byKey(const Key('rcv_reject_g')), '500');
      await t.enterText(find.byKey(const Key('rcv_reason')), 'dập');
      rcv.conflictOnce = true;
      await t.ensureVisible(find.byKey(const Key('rcv_add')));
      await t.tap(find.byKey(const Key('rcv_add')));
      await t.pumpAndSettle();
      expect(find.textContaining('đã tải lại phiếu'), findsOneWidget);
      // gửi lại (phiên bản mới sau khi tải lại)
      await t.ensureVisible(find.byKey(const Key('rcv_add')));
      await t.tap(find.byKey(const Key('rcv_add')));
      await t.pumpAndSettle();
      expect(find.textContaining('nhận 9,5 ki-lô-gam'), findsOneWidget);
      final sent =
          ((rcv.receipt!['lines'] as List).first as Map)['sent'] as Map;
      expect(sent['rejected_g'], 500);
      expect(sent['reject_reason'], 'dập');
      await t.tap(find.byKey(const Key('rcv_del_1')));
      await t.pumpAndSettle();
      expect(find.text('Chưa có dòng hàng'), findsOneWidget);
      await c.lock(); // dọn đồng hồ tự khóa trước khi test kết thúc
      await t.pumpAndSettle();
    },
  );

  testWidgets(
    'đang ở phiếu nhận mà khóa màn hình ⇒ đóng hết màn nhận hàng, hiện màn đăng nhập; chọn loại thùng mà không ghi số thùng ⇒ báo',
    (t) async {
      final c = await home(t);
      await t.tap(find.byKey(const Key('open_receiving')));
      await t.pumpAndSettle();
      await choose(t, const Key('rcv_supplier'), 'N1 — Vườn nho Ninh Thuận');
      await choose(t, const Key('rcv_location'), 'LANH — Kho lạnh');
      await t.tap(find.byKey(const Key('rcv_create')));
      await t.pumpAndSettle();
      await t.enterText(find.byKey(const Key('rcv_sku_q')), 'nho');
      await t.tap(find.byKey(const Key('rcv_sku_search')));
      await t.pumpAndSettle();
      await choose(
        t,
        const Key('rcv_container_0'),
        'Thùng 5 ki-lô-gam — bì 200 gam',
      );
      await t.enterText(find.byKey(const Key('rcv_gross')), '15220');
      await t.pumpAndSettle();
      // xem trước: chưa ghi số thùng ⇒ tịnh = cả bì; thêm dòng ⇒ báo phải ghi số thùng, không gửi
      expect(find.textContaining('Tịnh ≈ 15,22 ki-lô-gam'), findsOneWidget);
      await t.ensureVisible(find.byKey(const Key('rcv_add')));
      await t.tap(find.byKey(const Key('rcv_add')));
      await t.pumpAndSettle();
      expect(find.textContaining('ghi số thùng'), findsOneWidget);
      expect(rcv.receipt!['lines'], isEmpty);
      await t.enterText(find.byKey(const Key('rcv_crates')), '3');
      await t.pumpAndSettle();
      expect(find.textContaining('Tịnh ≈ 14,62 ki-lô-gam'), findsOneWidget);
      // khóa màn hình (hết giờ / bấm khóa) ⇒ màn nhận hàng đóng, phiếu không còn hiện
      await c.lock();
      await t.pumpAndSettle();
      expect(find.text('Đăng nhập nhân viên'), findsOneWidget);
      expect(find.byKey(const Key('rcv_add')), findsNothing);
      expect(find.byKey(const Key('rcv_create')), findsNothing);
    },
  );

  testWidgets(
    'ảnh nhận hàng: chụp chứng từ giao + thùng hàng ⇒ tải lên rồi gắn vào phiếu; bỏ chụp ⇒ không gửi gì; thêm dòng vẫn giữ số ảnh',
    (t) async {
      final c = await home(t);
      await t.tap(find.byKey(const Key('open_receiving')));
      await t.pumpAndSettle();
      await choose(t, const Key('rcv_supplier'), 'N1 — Vườn nho Ninh Thuận');
      await choose(t, const Key('rcv_location'), 'LANH — Kho lạnh');
      await t.tap(find.byKey(const Key('rcv_create')));
      await t.pumpAndSettle();
      expect(find.text('Ảnh đã gắn: 0'), findsOneWidget);

      await t.ensureVisible(find.byKey(const Key('rcv_photo_doc')));
      await t.tap(find.byKey(const Key('rcv_photo_doc')));
      await t.pumpAndSettle();
      expect(find.text('Đã gắn ảnh chứng từ giao'), findsOneWidget);
      expect(find.text('Ảnh đã gắn: 1'), findsOneWidget);
      final pre = rcv.presigns.single;
      expect(pre['kind'], 'PHOTO_RECEIPT');
      expect(pre['capture_source'], 'CAMERA');
      expect(fake.uploads.single.bodyBytes, jpeg);
      expect(rcv.photos.single['file_id'], 'f1');
      expect(rcv.photos.single['role'], 'DOCUMENT');

      // bỏ chụp ⇒ không tải, không gắn, không báo "đã gắn"
      capture = () async => null;
      await t.tap(find.byKey(const Key('rcv_photo_goods')));
      await t.pumpAndSettle();
      expect(rcv.presigns, hasLength(1));
      expect(find.textContaining('Đã gắn ảnh'), findsNothing);
      expect(find.text('Ảnh đã gắn: 1'), findsOneWidget);

      // thêm dòng (phản hồi không kèm danh sách ảnh) ⇒ số ảnh giữ nguyên
      await t.enterText(find.byKey(const Key('rcv_sku_q')), 'nho');
      await t.tap(find.byKey(const Key('rcv_sku_search')));
      await t.pumpAndSettle();
      await t.enterText(find.byKey(const Key('rcv_gross')), '10000');
      await t.ensureVisible(find.byKey(const Key('rcv_add')));
      await t.tap(find.byKey(const Key('rcv_add')));
      await t.pumpAndSettle();
      expect(find.text('Đã thêm dòng'), findsOneWidget);
      expect(find.text('Ảnh đã gắn: 1'), findsOneWidget);

      capture = () async => CapturedPhoto(jpeg, DateTime.now());
      await t.ensureVisible(find.byKey(const Key('rcv_photo_goods')));
      await t.tap(find.byKey(const Key('rcv_photo_goods')));
      await t.pumpAndSettle();
      expect(find.text('Ảnh đã gắn: 2'), findsOneWidget);
      expect(rcv.photos.last['role'], 'GOODS');

      // máy ảnh hỏng ⇒ báo lỗi tiếng Việt, không gửi
      capture = () async => throw CameraUnavailable();
      await t.tap(find.byKey(const Key('rcv_photo_goods')));
      await t.pumpAndSettle();
      expect(rcv.presigns, hasLength(2));
      expect(find.textContaining('không chụp ảnh được'), findsWidgets);
      await c.lock(); // dọn đồng hồ tự khóa trước khi test kết thúc
      await t.pumpAndSettle();
    },
  );

  testWidgets('máy đặt ở cửa hàng (không phải kho) ⇒ không có nút nhận hàng', (
    t,
  ) async {
    fake.warehouseId = null;
    final c = await home(t);
    expect(find.byKey(const Key('open_receiving')), findsNothing);
    await c.lock(); // dọn đồng hồ tự khóa trước khi test kết thúc
    await t.pumpAndSettle();
  });

  test('hiển thị khối lượng', () {
    expect(grams(14620), '14,62 ki-lô-gam');
    expect(grams(620), '620 gam');
    expect(grams(10000), '10 ki-lô-gam');
    expect(grams(null), '—');
  });
}
