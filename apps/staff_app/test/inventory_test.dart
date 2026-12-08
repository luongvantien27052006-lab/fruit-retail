import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:staff_app/app_controller.dart';
import 'package:staff_app/core/api_client.dart';
import 'package:staff_app/core/device_identity.dart';
import 'package:staff_app/core/photo.dart';
import 'package:staff_app/inventory/transfers.dart';
import 'package:staff_app/inventory/common.dart' show bookText, varianceText;
import 'package:staff_app/main.dart';

import 'fake_api.dart';

final jpeg = Uint8List.fromList([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 5]);

/// API sổ kho giả: điều chuyển (soạn / xuất / nhận có ngưỡng lệch 10% bắt buộc lý do + ảnh như máy chủ), phiếu hủy (bắt
/// buộc ảnh khi gửi), tải ảnh hai bước.
class FakeInventory {
  final requests = <String>[];
  final bodies = <String, Map<String, dynamic>?>{};
  final transfers = <String, Map<String, dynamic>>{};
  final spoilages = <String, Map<String, dynamic>>{};
  final presigns = <Map<String, dynamic>>[];
  final completed = <String>[];
  int fileSeq = 0;
  int spSeq = 0;

  http.Response ok(Object b, [int s = 200]) => http.Response(
    jsonEncode(b),
    s,
    headers: {'content-type': 'application/json; charset=utf-8'},
  );
  http.Response err(int s, String code, String msg) => http.Response(
    jsonEncode({'code': code, 'message': msg}),
    s,
    headers: {'content-type': 'application/json; charset=utf-8'},
  );

  static const storeId = '00000000-0000-4000-8000-0000000000s1';
  static Map<String, dynamic> loc(
    String id,
    String code,
    String name, {
    String? store,
    String? wh,
  }) => {
    'id': id,
    'code': code,
    'name': name,
    'store_id': store,
    'warehouse_id': wh,
  };
  static final cold = loc('w1', 'LANH', 'Kho lạnh', wh: 'wh1');
  static final shelf = loc('s1', 'KE', 'Kệ bán', store: storeId);

  /// bước hoàn tất tải ảnh trả REJECTED (máy chủ đối chiếu mã băm lệch)
  bool rejectNext = false;

  void seed() {
    Map<String, dynamic> line(
      String id,
      int no,
      String sku,
      String batch,
      int g,
      int? shipped, {
      String type = 'WEIGHT',
      int? units,
    }) => {
      'id': id,
      'line_no': no,
      'sku': {
        'id': 'k$no',
        'sku_code': 'S$no',
        'name': sku,
        'sale_unit_type': type,
      },
      'batch': {'id': 'b$no', 'code': batch, 'expiry_date': '2026-12-20'},
      'requested_g': g,
      'requested_units': units ?? 0,
      'shipped_g': shipped,
      'shipped_units': shipped == null ? null : (units ?? 0),
      'received_g': null,
      'received_units': null,
      'variance_reason': null,
    };
    transfers['t1'] = {
      'id': 't1',
      'code': 'DC-1',
      'status': 'IN_TRANSIT',
      'version': 3,
      'overdue': false,
      'note': null,
      'from_location': cold,
      'to_location': shelf,
      'photos': <Object>[],
      'lines': [
        line('l1', 1, 'Xoài cát', 'B-XOAI', 2000, 2000),
        line('l2', 2, 'Cam sành', 'B-CAM', 1000, 1000),
        line(
          'l4',
          3,
          'Bưởi da xanh',
          'B-BUOI',
          6000,
          6000,
          type: 'PIECE_BY_WEIGHT',
          units: 4,
        ),
      ],
    };
    transfers['t2'] = {
      'id': 't2',
      'code': 'DC-2',
      'status': 'PICKING',
      'version': 1,
      'overdue': false,
      'note': 'Giao sáng',
      'from_location': cold,
      'to_location': shelf,
      'photos': <Object>[],
      'lines': [line('l3', 1, 'Nho xanh', 'B-NHO', 3000, null)],
    };
  }

  final stocktakes = <String, Map<String, dynamic>>{};
  int stSeq = 0;

  Map<String, dynamic> newStocktake(
    String id,
    String code, {
    String by = 'u1',
  }) {
    Map<String, dynamic> l(
      String lid,
      String name,
      String type,
      String batch,
    ) => {
      'id': lid,
      'sku': {
        'id': 'k-$lid',
        'sku_code': 'S',
        'name': name,
        'sale_unit_type': type,
      },
      'batch': {'id': 'b-$lid', 'code': batch, 'expiry_date': '2026-12-15'},
      'book_g': null,
      'book_units': null,
      'counted_g': null,
      'counted_units': null,
      'spoiled_g': 0,
      'spoiled_units': 0,
      'variance_g': null,
      'variance_units': null,
      'within_norm': null,
      'explanation': null,
      'counted_at': null,
    };
    return {
      'id': id,
      'code': code,
      'status': 'DRAFT',
      'version': 0,
      'location': shelf,
      'blind': true,
      'can_see_book': false,
      'created_by': {'id': by, 'name': 'Nhân viên'},
      'lines': [
        l('c1', 'Xoài cát', 'WEIGHT', 'B-XOAI'),
        l('c2', 'Bưởi da xanh', 'PIECE_BY_WEIGHT', 'B-BUOI'),
        l('c3', 'Táo hộp', 'PIECE_FIXED', 'B-TAO'),
      ],
    };
  }

  Map<String, dynamic> wireSt(Map<String, dynamic> s) {
    final ls = (s['lines'] as List).cast<Map<String, dynamic>>();
    return {
      ...s,
      'summary': {
        'all': ls.length,
        'matched': null,
        'variance': null,
        'uncounted': ls.where((l) => l['counted_at'] == null).length,
      },
    };
  }

  Map<String, dynamic> wireSp(Map<String, dynamic> s) => {
    ...s,
    'line_count': (s['lines'] as List).length,
  };

  Future<http.Response?> handle(
    http.Request req,
    Map<String, dynamic>? body,
  ) async {
    final p = req.url.path;
    final m = req.method;
    requests.add('$m $p');
    bodies['$m $p'] = body;

    // ───── tải ảnh
    if (m == 'POST' && p == '/v1/files/presign') {
      presigns.add(body!);
      final id = 'f${++fileSeq}';
      return ok({
        'id': id,
        'upload_url': 'https://files.test/up/$id?sig=1',
        'method': 'PUT',
        'headers': {'Content-Type': body['mime']},
      });
    }
    if (m == 'POST' && p.startsWith('/v1/files/') && p.endsWith('/complete')) {
      completed.add(p.split('/')[3]);
      final rej = rejectNext;
      rejectNext = false;
      return ok({'id': p.split('/')[3], 'status': rej ? 'REJECTED' : 'READY'});
    }

    // ───── điều chuyển
    if (m == 'GET' && p == '/v1/admin/transfers') {
      final st = req.url.queryParameters['status'];
      return ok({
        'items': transfers.values.where((t) => t['status'] == st).toList(),
        'next_after': null,
      });
    }
    final tm = RegExp(r'^/v1/admin/transfers/(t\d)(/.*)?$').firstMatch(p);
    if (tm != null) {
      final t = transfers[tm.group(1)]!;
      final rest = tm.group(2) ?? '';
      if (m == 'GET') return ok(t);
      final v = (body?['version'] as num?)?.toInt();
      if (v != t['version']) {
        return err(409, 'VERSION_CONFLICT', 'Phiếu vừa được người khác sửa');
      }
      final lines = (t['lines'] as List).cast<Map<String, dynamic>>();
      if (m == 'PATCH' && rest.startsWith('/lines/')) {
        final l = lines.firstWhere((x) => x['id'] == rest.split('/').last);
        final b = body!['line'] as Map<String, dynamic>;
        if (b.containsKey('shipped_g')) l['shipped_g'] = b['shipped_g'];
        if (b.containsKey('shipped_units')) {
          l['shipped_units'] = b['shipped_units'];
        }
      } else if (rest == '/ship') {
        for (final l in lines) {
          l['shipped_g'] ??= l['requested_g'];
          l['shipped_units'] ??= l['requested_units'];
        }
        t['status'] = 'IN_TRANSIT';
      } else if (rest == '/photos') {
        (t['photos'] as List).add({
          'file_id': body!['file_id'],
          'line_id': body['line_id'],
          'captured_at': '2026-12-03T10:00:00Z',
        });
      } else if (rest == '/receive') {
        final photos = (t['photos'] as List).cast<Map<String, dynamic>>();
        for (final x in (body!['lines'] as List).cast<Map<String, dynamic>>()) {
          final l = lines.firstWhere((y) => y['id'] == x['line_id']);
          final sg = (l['shipped_g'] as num).toInt();
          final rg = (x['received_g'] as num? ?? 0).toInt();
          if (overThreshold(sg, rg)) {
            if ((x['variance_reason'] as String?)?.isNotEmpty != true) {
              return err(
                400,
                'INVALID_REQUEST',
                'Dòng ${l['line_no']} lệch vượt ngưỡng — bắt buộc ghi lý do',
              );
            }
            if (!photos.any(
              (ph) => ph['line_id'] == null || ph['line_id'] == l['id'],
            )) {
              return err(
                400,
                'INVALID_REQUEST',
                'Dòng ${l['line_no']} lệch vượt ngưỡng — bắt buộc ảnh chụp',
              );
            }
          }
          l['received_g'] = rg;
          l['received_units'] = x['received_units'];
          l['variance_reason'] = x['variance_reason'];
        }
        t['status'] = 'RECEIVED';
      } else if (rest == '/close') {
        t['status'] = 'CLOSED';
      } else {
        return null;
      }
      t['version'] = v! + 1;
      return ok(t);
    }

    // ───── kiểm kê
    if (m == 'GET' && p == '/v1/admin/stocktakes') {
      return ok({
        'items': stocktakes.values
            .where((x) => x['status'] == req.url.queryParameters['status'])
            .map((x) {
              final w = wireSt(x)..remove('lines');
              return w;
            })
            .toList(),
        'next_after': null,
      });
    }
    if (m == 'POST' && p == '/v1/admin/stocktakes') {
      final id = 'st${++stSeq}';
      stocktakes[id] = newStocktake(id, 'KK-$stSeq')
        ..['blind'] = body!['blind'];
      return ok(wireSt(stocktakes[id]!), 201);
    }
    final km = RegExp(r'^/v1/admin/stocktakes/(st\d+)(/.*)?$').firstMatch(p);
    if (km != null) {
      final x = stocktakes[km.group(1)]!;
      final rest = km.group(2) ?? '';
      if (m == 'GET') return ok(wireSt(x));
      if (m == 'DELETE' && rest.isEmpty) {
        stocktakes.remove(km.group(1));
        return http.Response('', 204);
      }
      final v =
          (body?['version'] as num?)?.toInt() ??
          int.tryParse(req.url.queryParameters['version'] ?? '');
      if (v != x['version']) {
        return err(409, 'VERSION_CONFLICT', 'Phiếu vừa được người khác sửa');
      }
      final ls = (x['lines'] as List).cast<Map<String, dynamic>>();
      if (m == 'PATCH' && rest.startsWith('/lines/')) {
        final l = ls.firstWhere((y) => y['id'] == rest.split('/').last);
        if (body!.containsKey('counted_g') ||
            body.containsKey('counted_units')) {
          l['counted_g'] = body['counted_g'] ?? 0;
          l['counted_units'] = body['counted_units'] ?? 0;
          l['counted_at'] = '2026-12-03T10:00:00Z';
        }
        if (body.containsKey('explanation')) {
          l['explanation'] = body['explanation'];
        }
      } else if (m == 'DELETE' && rest.startsWith('/lines/')) {
        ls.removeWhere((y) => y['id'] == rest.split('/').last);
      } else if (rest == '/submit') {
        x['status'] = 'PENDING_APPROVAL';
      } else {
        return null;
      }
      x['version'] = v! + 1;
      return ok(wireSt(x));
    }

    // ───── hủy hàng
    if (m == 'GET' && p == '/v1/admin/locations') {
      return ok({
        'items': [
          {...loc('s1', 'KE', 'Kệ bán'), 'type': 'SHELF', 'archived_at': null},
          {
            ...loc('s2', 'TRANSIT', 'Đang vận chuyển'),
            'type': 'IN_TRANSIT',
            'archived_at': null,
          },
        ],
      });
    }
    if (m == 'GET' && p == '/v1/admin/stock') {
      expect(req.url.queryParameters['location_id'], 's1');
      return ok({
        'items': [
          {
            'location': loc('s1', 'KE', 'Kệ bán'),
            'batch': {
              'id': 'b9',
              'code': 'B-XOAI-9',
              'expiry_date': '2026-12-10',
              'status': 'ACTIVE',
            },
            'sku': {
              'id': 'k9',
              'sku_code': 'XOAI',
              'name': 'Xoài cát',
              'sale_unit_type': 'WEIGHT',
            },
            'on_hand_g': 5000,
            'on_hand_units': 0,
          },
        ],
        'next_after': null,
      });
    }
    if (m == 'GET' && p == '/v1/admin/spoilages') {
      final st = req.url.queryParameters['status'];
      return ok({
        'items': spoilages.values
            .where((s) => s['status'] == st)
            .map(wireSp)
            .toList(),
        'next_after': null,
      });
    }
    if (m == 'POST' && p == '/v1/admin/spoilages') {
      final id = 'sp${++spSeq}';
      spoilages[id] = {
        'id': id,
        'code': 'PH-$spSeq',
        'status': 'DRAFT',
        'version': 0,
        'location': loc('s1', 'KE', 'Kệ bán'),
        'reason': body!['reason_code'],
        'note': body['note'],
        'stocktake': null,
        'created_by': {'id': 'u1', 'name': 'Nhân viên'},
        'photos': <Object>[],
        'lines': [
          for (final l in (body['lines'] as List).cast<Map<String, dynamic>>())
            {
              'id': 'sl$spSeq',
              'batch': {
                'id': l['batch_id'],
                'code': 'B-XOAI-9',
                'expiry_date': '2026-12-10',
              },
              'sku': {
                'id': 'k9',
                'sku_code': 'XOAI',
                'name': 'Xoài cát',
                'sale_unit_type': 'WEIGHT',
              },
              'qty_g': l['qty_g'] ?? 0,
              'qty_units': l['qty_units'] ?? 0,
            },
        ],
      };
      return ok(spoilages[id]!, 201);
    }
    final sm = RegExp(r'^/v1/admin/spoilages/(sp\d+)(/.*)?$').firstMatch(p);
    if (sm != null) {
      final s = spoilages[sm.group(1)]!;
      final rest = sm.group(2) ?? '';
      if (m == 'GET') return ok(s);
      if (m == 'DELETE' && rest.isEmpty) {
        spoilages.remove(sm.group(1));
        return http.Response('', 204);
      }
      final v =
          (body?['version'] as num?)?.toInt() ??
          int.tryParse(req.url.queryParameters['version'] ?? '');
      if (v != s['version']) {
        return err(409, 'VERSION_CONFLICT', 'Phiếu vừa được người khác sửa');
      }
      if (rest == '/photos') {
        (s['photos'] as List).add({
          'file_id': body!['file_id'],
          'line_id': body['line_id'],
          'captured_at': '2026-12-03T10:00:00Z',
        });
      } else if (rest == '/submit') {
        if ((s['photos'] as List).isEmpty) {
          return err(
            400,
            'INVALID_REQUEST',
            'Phiếu hủy bắt buộc ít nhất một ảnh chụp trực tiếp',
          );
        }
        s['status'] = 'PENDING_APPROVAL';
      } else if (m == 'DELETE' && rest.startsWith('/lines/')) {
        final id = rest.split('/').last;
        (s['lines'] as List).removeWhere((x) => (x as Map)['id'] == id);
      } else if (rest == '/lines' && m == 'POST') {
        (s['lines'] as List).add({
          'id': 'sl-x${(s['lines'] as List).length}',
          'batch': {
            'id': body!['batch_id'],
            'code': 'B-XOAI-9',
            'expiry_date': '2026-12-10',
          },
          'sku': {
            'id': 'k9',
            'sku_code': 'XOAI',
            'name': 'Xoài cát',
            'sale_unit_type': 'WEIGHT',
          },
          'qty_g': body['qty_g'] ?? 0,
          'qty_units': body['qty_units'] ?? 0,
        });
      } else {
        return null;
      }
      s['version'] = v! + 1;
      return ok(s);
    }
    return null;
  }
}

void main() {
  late FakeApi fake;
  late FakeInventory inv;
  late MemoryDeviceStore store;
  late Future<CapturedPhoto?> Function() capture;

  setUp(() {
    fake = FakeApi();
    inv = FakeInventory()..seed();
    fake.extra = inv.handle;
    store = MemoryDeviceStore();
    capture = () async => CapturedPhoto(jpeg, DateTime.now());
  });

  Future<AppController> home(WidgetTester t, {bool shipper = false}) async {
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
    if (shipper) {
      await t.tap(find.byKey(const Key('mode')));
      await t.pumpAndSettle();
      await t.tap(find.text('Giao hàng').last);
      await t.pumpAndSettle();
    }
    await t.enterText(find.byKey(const Key('device_name')), 'Máy cửa hàng');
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

  Future<void> tap(WidgetTester t, Key k) async {
    await t.ensureVisible(find.byKey(k));
    await t.tap(find.byKey(k));
    await t.pumpAndSettle();
  }

  Future<void> done(WidgetTester t, AppController c) async {
    await c.lock(); // dọn đồng hồ tự khóa trước khi test kết thúc
    await t.pumpAndSettle();
  }

  testWidgets(
    'nhận điều chuyển: lệch 15% ⇒ báo cần lý do + ảnh; chụp ảnh dòng (tải hai bước) ⇒ ghi nhận; ô trống ⇒ nhận đúng lượng xuất; đóng phiếu',
    (t) async {
      final c = await home(t);
      await tap(t, const Key('open_transfers'));
      expect(find.byKey(const Key('tr_item_DC-1')), findsOneWidget);
      // phiếu đang soạn có nơi xuất ở kho ⇒ máy cửa hàng không thấy (không có việc ở đây)
      expect(find.byKey(const Key('tr_item_DC-2')), findsNothing);
      await tap(t, const Key('tr_item_DC-1'));
      expect(find.text('Phiếu DC-1 — Đang vận chuyển'), findsOneWidget);

      await t.enterText(find.byKey(const Key('tr_recv_g_1')), '1700');
      await t.pumpAndSettle();
      expect(find.byKey(const Key('tr_over_1')), findsOneWidget);
      expect(find.byKey(const Key('tr_over_2')), findsNothing);
      // bưởi (cân theo quả): chỉ cân lại gam, bỏ trống số quả ⇒ số quả = đã xuất, không báo lệch
      await t.enterText(find.byKey(const Key('tr_recv_g_3')), '5900');
      await t.pumpAndSettle();
      expect(find.byKey(const Key('tr_over_3')), findsNothing);
      // chưa có lý do ⇒ máy chủ từ chối, phiếu không đổi
      await tap(t, const Key('tr_receive'));
      await tap(t, const Key('tr_receive_yes'));
      expect(find.textContaining('bắt buộc ghi lý do'), findsOneWidget);
      await t.enterText(
        find.byKey(const Key('tr_reason_1')),
        'Dập khi bốc xếp',
      );
      await tap(t, const Key('tr_receive'));
      await tap(t, const Key('tr_receive_yes'));
      expect(find.textContaining('bắt buộc ảnh chụp'), findsOneWidget);
      expect(inv.transfers['t1']!['status'], 'IN_TRANSIT');

      // chụp ảnh dòng 1 ⇒ xin chỗ tải (CAMERA, mã băm, giờ chụp) ⇒ PUT kho file ⇒ hoàn tất ⇒ gắn vào dòng
      await tap(t, const Key('tr_photo_1'));
      expect(find.text('Đã gắn ảnh cho dòng 1'), findsOneWidget);
      expect(find.text('Ảnh đã gắn: 1'), findsOneWidget);
      final pre = inv.presigns.single;
      expect(pre['capture_source'], 'CAMERA');
      expect(pre['kind'], 'PHOTO_SPOILAGE');
      expect(pre['bytes'], jpeg.length);
      final sha = (await Sha256().hash(
        jpeg,
      )).bytes.map((x) => x.toRadixString(16).padLeft(2, '0')).join();
      expect(pre['sha256'], sha);
      expect(DateTime.parse(pre['captured_at'] as String).isUtc, isTrue);
      final up = fake.uploads.single;
      expect(up.method, 'PUT');
      expect(up.bodyBytes, jpeg);
      expect(
        up.headers['authorization'],
        isNull,
      ); // đường dẫn đã ký — không gửi token
      expect(up.headers['x-device-id'], isNull);
      expect(inv.completed, ['f1']);
      expect(inv.bodies['POST /v1/admin/transfers/t1/photos'], {
        'version': 3,
        'file_id': 'f1',
        'line_id': 'l1',
      });
      // ô nhập vẫn giữ sau khi gắn ảnh (cùng trạng thái)
      expect(find.text('1700'), findsOneWidget);

      await tap(t, const Key('tr_receive'));
      await tap(t, const Key('tr_receive_yes'));
      expect(find.text('Đã ghi nhận nhận hàng'), findsOneWidget);
      expect(find.text('Phiếu DC-1 — Đã nhận'), findsOneWidget);
      final sent =
          (inv.bodies['POST /v1/admin/transfers/t1/receive']!['lines'] as List)
              .cast<Map<String, dynamic>>();
      expect(sent[0], {
        'line_id': 'l1',
        'received_g': 1700,
        'received_units': 0,
        'variance_reason': 'Dập khi bốc xếp',
      });
      // dòng 2 để trống ⇒ nhận đúng lượng đã xuất
      expect(sent[1], {
        'line_id': 'l2',
        'received_g': 1000,
        'received_units': 0,
      });
      expect(sent[2], {
        'line_id': 'l4',
        'received_g': 5900,
        'received_units': 4,
      });
      expect(find.byKey(const Key('tr_recv_g_1')), findsNothing);

      await tap(t, const Key('tr_close'));
      expect(find.text('Phiếu DC-1 — Đã đóng'), findsOneWidget);
      await done(t, c);
    },
  );

  testWidgets(
    'kho soạn hàng: ghi lượng xuất thực tế ⇒ xuất (hỏi lại); người khác vừa sửa ⇒ tải lại; gõ mà chưa ghi ⇒ chặn xuất',
    (t) async {
      fake.warehouseId = 'wh1';
      final c = await home(t);
      await tap(t, const Key('open_transfers'));
      // phiếu đang vận chuyển về cửa hàng ⇒ máy kho không thấy
      expect(find.byKey(const Key('tr_item_DC-1')), findsNothing);
      await tap(t, const Key('tr_item_DC-2'));
      expect(find.text('Ghi chú: Giao sáng'), findsOneWidget);
      await tap(t, const Key('tr_ship_save_1'));
      expect(find.textContaining('Ghi lượng xuất thực tế'), findsWidgets);
      await t.enterText(find.byKey(const Key('tr_ship_g_1')), '2.950');
      inv.transfers['t2']!['version'] = 2; // người khác vừa sửa phiếu
      await tap(t, const Key('tr_ship_save_1'));
      expect(find.textContaining('đã tải lại phiếu'), findsOneWidget);
      // "1.5" không đoán là 15 hay 1,5 ⇒ báo
      await t.enterText(find.byKey(const Key('tr_ship_g_1')), '1.5');
      await tap(t, const Key('tr_ship_save_1'));
      expect(find.textContaining('chỉ ghi số nguyên'), findsOneWidget);
      await t.enterText(find.byKey(const Key('tr_ship_g_1')), '2.950');
      await tap(t, const Key('tr_ship_save_1'));
      expect(find.text('Đã ghi lượng xuất dòng 1'), findsOneWidget);
      // gõ số mới mà chưa bấm ghi ⇒ không cho xuất (máy chủ sẽ dùng số cũ)
      await t.enterText(find.byKey(const Key('tr_ship_g_1')), '3000');
      await tap(t, const Key('tr_ship'));
      expect(
        find.textContaining('Dòng 1: lượng xuất đã gõ chưa ghi'),
        findsOneWidget,
      );
      expect(find.byKey(const Key('tr_ship_yes')), findsNothing);
      await t.enterText(find.byKey(const Key('tr_ship_g_1')), '2950');
      expect(inv.bodies['PATCH /v1/admin/transfers/t2/lines/l3'], {
        'version': 2,
        'line': {'shipped_g': 2950},
      });
      await tap(t, const Key('tr_ship'));
      await tap(t, const Key('tr_ship_no'));
      expect(inv.transfers['t2']!['status'], 'PICKING');
      await tap(t, const Key('tr_ship'));
      await tap(t, const Key('tr_ship_yes'));
      expect(find.text('Phiếu DC-2 — Đang vận chuyển'), findsOneWidget);
      expect(find.textContaining('Xuất 2,95 ki-lô-gam'), findsOneWidget);
      await done(t, c);
    },
  );

  testWidgets(
    'hủy hàng: tìm lô ở kệ ⇒ tạo phiếu tạm ⇒ chưa ảnh không gửi được ⇒ chụp ảnh cả phiếu ⇒ gửi duyệt',
    (t) async {
      final c = await home(t);
      await tap(t, const Key('open_spoilages'));
      // chỉ một vị trí dùng được (bỏ vị trí đang vận chuyển) ⇒ chọn sẵn
      expect(find.text('KE — Kệ bán'), findsOneWidget);
      await t.enterText(find.byKey(const Key('sp_note')), 'Thối đáy thùng');
      await t.enterText(find.byKey(const Key('bp_q')), 'xoai');
      await tap(t, const Key('bp_search'));
      expect(
        find.textContaining('B-XOAI-9 — Xoài cát — còn 5 ki-lô-gam'),
        findsOneWidget,
      );
      await tap(t, const Key('bp_submit'));
      expect(find.text('Ghi khối lượng (gam) hoặc số đơn vị'), findsOneWidget);
      await t.enterText(find.byKey(const Key('bp_g')), '400');
      await tap(t, const Key('bp_submit'));
      expect(find.text('Phiếu PH-1 — Phiếu tạm'), findsOneWidget);
      expect(inv.bodies['POST /v1/admin/spoilages'], {
        'location_id': 's1',
        'reason_code': 'ROTTEN',
        'note': 'Thối đáy thùng',
        'lines': [
          {'batch_id': 'b9', 'qty_g': 400},
        ],
      });
      final submit = find.byKey(const Key('sp_submit'));
      expect(t.widget<FilledButton>(submit).onPressed, isNull);

      // bỏ chụp ⇒ không gửi gì
      capture = () async => null;
      await tap(t, const Key('sp_photo_all'));
      expect(inv.presigns, isEmpty);
      capture = () async => CapturedPhoto(jpeg, DateTime.now());
      await tap(t, const Key('sp_photo_all'));
      expect(find.text('Ảnh đã gắn: 1'), findsOneWidget);
      await tap(t, const Key('sp_submit'));
      expect(find.text('Đã gửi duyệt'), findsOneWidget);
      expect(find.text('Phiếu PH-1 — Chờ duyệt'), findsOneWidget);
      // quay lại danh sách ⇒ phiếu nằm ở "Đang chờ duyệt"
      await t.pageBack();
      await t.pumpAndSettle();
      expect(find.byKey(const Key('sp_item_PH-1')), findsOneWidget);
      await done(t, c);
    },
  );

  testWidgets(
    'phiếu hủy tạm: thêm dòng, xóa dòng, xóa phiếu; phiếu của người khác chỉ xem',
    (t) async {
      final c = await home(t);
      await tap(t, const Key('open_spoilages'));
      await t.enterText(find.byKey(const Key('bp_q')), 'xoai');
      await tap(t, const Key('bp_search'));
      await t.enterText(find.byKey(const Key('bp_g')), '400');
      await tap(t, const Key('bp_submit'));
      // chỉ một dòng ⇒ không xóa được dòng cuối
      expect(
        t.widget<IconButton>(find.byKey(const Key('sp_del_1'))).onPressed,
        isNull,
      );
      await t.enterText(find.byKey(const Key('bp_q')), 'xoai');
      await tap(t, const Key('bp_search'));
      await t.enterText(find.byKey(const Key('bp_g')), '1.200');
      await tap(t, const Key('bp_submit'));
      expect(find.text('Đã thêm dòng'), findsOneWidget);
      expect(inv.bodies['POST /v1/admin/spoilages/sp1/lines'], {
        'version': 0,
        'batch_id': 'b9',
        'qty_g': 1200,
      });
      expect(find.byKey(const Key('sp_line_2')), findsOneWidget);
      await tap(t, const Key('sp_del_1'));
      expect(find.text('Đã xóa dòng 1'), findsOneWidget);

      // người khác lập ⇒ chỉ xem, không có nút sửa / gửi
      inv.spoilages['sp1']!['created_by'] = {'id': 'u9', 'name': 'Người khác'};
      await t.pageBack();
      await t.pumpAndSettle();
      await tap(t, const Key('sp_item_PH-1'));
      expect(find.byKey(const Key('sp_readonly')), findsOneWidget);
      expect(find.byKey(const Key('sp_submit')), findsNothing);
      expect(find.byKey(const Key('sp_photo_all')), findsNothing);
      inv.spoilages['sp1']!['created_by'] = {'id': 'u1', 'name': 'Nhân viên'};
      await t.pageBack();
      await t.pumpAndSettle();

      await tap(t, const Key('sp_item_PH-1'));
      await tap(t, const Key('sp_remove'));
      await tap(t, const Key('sp_remove_yes'));
      expect(inv.spoilages, isEmpty);
      expect(find.text('Không có phiếu tạm'), findsOneWidget);
      await done(t, c);
    },
  );

  testWidgets(
    'kiểm kê: đếm mù không thấy tồn sổ; ô theo kiểu bán; cân theo quả chỉ cân gam là đủ; đếm mù đã đếm chỉ ghi giải trình; còn lô chưa đếm ⇒ chặn gửi; bỏ lô ⇒ gửi',
    (t) async {
      inv.stocktakes['st9'] = inv.newStocktake('st9', 'KK-9');
      final c = await home(t);
      await tap(t, const Key('open_stocktakes'));
      expect(find.textContaining('Đã đếm 0 / 3 lô · đếm mù'), findsOneWidget);
      await tap(t, const Key('st_item_KK-9'));
      expect(find.text('Phiếu KK-9 — Phiếu tạm'), findsOneWidget);
      expect(find.textContaining('Tồn sổ'), findsNothing);
      // xoài (cân): chỉ ô gam; táo hộp (đếm): chỉ ô số; bưởi (cân theo quả): cả hai
      expect(find.byKey(const Key('st_u_1')), findsNothing);
      expect(find.byKey(const Key('st_g_3')), findsNothing);
      expect(find.byKey(const Key('st_g_2')), findsOneWidget);
      expect(find.byKey(const Key('st_u_2')), findsOneWidget);

      await tap(t, const Key('st_save_1'));
      expect(find.text('Ghi số cân được (gam) của dòng 1'), findsOneWidget);
      await t.enterText(find.byKey(const Key('st_g_1')), '1.250');
      await tap(t, const Key('st_save_1'));
      expect(find.text('Đã ghi dòng 1'), findsOneWidget);
      expect(inv.bodies['PATCH /v1/admin/stocktakes/st9/lines/c1'], {
        'version': 0,
        'counted_g': 1250,
      });
      expect(find.textContaining('Đã đếm 1,25 ki-lô-gam'), findsOneWidget);
      // đếm mù, không thấy tồn sổ: đã đếm ⇒ không còn ô cân lại (máy chủ chỉ cho người duyệt sửa), chỉ ghi giải trình
      expect(find.byKey(const Key('st_g_1')), findsNothing);
      expect(find.byKey(const Key('st_locked_1')), findsOneWidget);
      await tap(t, const Key('st_save_1'));
      expect(find.text('Ghi giải trình của dòng 1'), findsOneWidget);
      await t.enterText(find.byKey(const Key('st_note_1')), 'Cân nhầm bì');
      await tap(t, const Key('st_save_1'));
      expect(inv.bodies['PATCH /v1/admin/stocktakes/st9/lines/c1'], {
        'version': 1,
        'explanation': 'Cân nhầm bì',
      });

      // bưởi (cân theo quả): chỉ cân gam, bỏ trống số quả ⇒ gửi được, không gửi số quả
      await t.enterText(find.byKey(const Key('st_g_2')), '5900');
      await t.enterText(find.byKey(const Key('st_note_2')), 'Một quả dập');
      await tap(t, const Key('st_save_2'));
      expect(inv.bodies['PATCH /v1/admin/stocktakes/st9/lines/c2'], {
        'version': 2,
        'counted_g': 5900,
        'explanation': 'Một quả dập',
      });
      expect(find.text('Đã đếm 2 / 3 lô'), findsOneWidget);

      await tap(t, const Key('st_submit'));
      expect(find.textContaining('Còn 1 lô chưa đếm'), findsOneWidget);
      expect(find.byKey(const Key('st_submit_yes')), findsNothing);
      await tap(t, const Key('st_drop_3'));
      expect(find.text('Đã bỏ dòng 3 khỏi phiếu'), findsOneWidget);
      await tap(t, const Key('st_submit'));
      await tap(t, const Key('st_submit_yes'));
      expect(find.text('Phiếu KK-9 — Chờ duyệt'), findsOneWidget);
      expect(find.byKey(const Key('st_g_1')), findsNothing);
      await done(t, c);
    },
  );

  testWidgets(
    'kiểm kê không đếm mù: thấy tồn sổ (kể cả âm), lệch ghi rõ thiếu / thừa; đã đếm vẫn cân lại được; ghi số quả mà thiếu gam ⇒ chặn',
    (t) async {
      final st = inv.newStocktake('st7', 'KK-7')
        ..['blind'] = false
        ..['can_see_book'] = true;
      final ls = (st['lines'] as List).cast<Map<String, dynamic>>();
      ls[0].addAll({
        'book_g': 1450,
        'counted_g': 1250,
        'counted_units': 0,
        'variance_g': -200,
        'variance_units': 0,
        'within_norm': false,
        'counted_at': '2026-12-03T10:00:00Z',
      });
      ls[1].addAll({'book_g': -300, 'book_units': 2});
      ls[2].addAll({
        'book_units': 10,
        'counted_units': 11,
        'variance_g': 0,
        'variance_units': 1,
        'counted_at': '2026-12-03T10:00:00Z',
      });
      inv.stocktakes['st7'] = st;
      final c = await home(t);
      await tap(t, const Key('open_stocktakes'));
      await tap(t, const Key('st_item_KK-7'));
      expect(
        find.textContaining('Lệch: thiếu 200 gam (ngoài định mức)'),
        findsOneWidget,
      );
      expect(find.textContaining('Lệch: thừa 1 đơn vị'), findsOneWidget);
      expect(
        find.textContaining('Tồn sổ âm 300 gam / 2 đơn vị'),
        findsOneWidget,
      );
      expect(find.byKey(const Key('st_locked_1')), findsNothing);
      expect(find.byKey(const Key('st_g_1')), findsOneWidget);

      await t.enterText(find.byKey(const Key('st_u_2')), '3');
      await tap(t, const Key('st_save_2'));
      expect(find.text('Ghi số cân được (gam) của dòng 2'), findsOneWidget);
      expect(
        inv.bodies.containsKey('PATCH /v1/admin/stocktakes/st7/lines/c2'),
        isFalse,
      );
      await done(t, c);
    },
  );

  test('chữ tồn sổ / lệch', () {
    expect(bookText(0, 0), '0');
    expect(bookText(-1500, null), 'âm 1,5 ki-lô-gam');
    expect(varianceText(0, 0), 'không lệch');
    expect(varianceText(-200, 3), 'thiếu 200 gam, thừa 3 đơn vị');
  });

  testWidgets(
    'kiểm kê: tạo phiếu mới (đếm mù mặc định) ⇒ mở; phiếu của người khác chỉ xem; xóa phiếu',
    (t) async {
      inv.stocktakes['st8'] = inv.newStocktake('st8', 'KK-8', by: 'u9');
      final c = await home(t);
      await tap(t, const Key('open_stocktakes'));
      await tap(t, const Key('st_item_KK-8'));
      expect(find.byKey(const Key('st_readonly')), findsOneWidget);
      expect(find.byKey(const Key('st_g_1')), findsNothing);
      expect(find.byKey(const Key('st_submit')), findsNothing);
      await t.pageBack();
      await t.pumpAndSettle();

      await tap(t, const Key('st_create'));
      expect(inv.bodies['POST /v1/admin/stocktakes'], {
        'location_id': 's1',
        'blind': true,
      });
      expect(find.text('Phiếu KK-1 — Phiếu tạm'), findsOneWidget);
      await tap(t, const Key('st_remove'));
      await tap(t, const Key('st_remove_yes'));
      expect(inv.stocktakes.containsKey('st1'), isFalse);
      expect(find.byKey(const Key('st_item_KK-8')), findsOneWidget);
      await done(t, c);
    },
  );

  testWidgets(
    'máy không có camera ⇒ báo dùng máy tính bảng; kho file từ chối ⇒ báo, không gắn ảnh',
    (t) async {
      final c = await home(t);
      await tap(t, const Key('open_transfers'));
      await tap(t, const Key('tr_item_DC-1'));
      capture = () async => throw CameraUnavailable();
      await tap(t, const Key('tr_photo_all'));
      expect(
        find.textContaining('Máy này không chụp ảnh được'),
        findsOneWidget,
      );
      capture = () async => CapturedPhoto(jpeg, DateTime.now());
      fake.uploadStatus = 403;
      await tap(t, const Key('tr_photo_all'));
      expect(find.textContaining('Kho file từ chối ảnh'), findsOneWidget);
      expect(inv.completed, isEmpty);
      expect(find.text('Ảnh đã gắn: 0'), findsOneWidget);
      // máy chủ đối chiếu lại thấy lệch ⇒ REJECTED ⇒ báo chụp lại, không gắn
      fake.uploadStatus = 200;
      inv.rejectNext = true;
      await tap(t, const Key('tr_photo_all'));
      expect(
        find.textContaining('Máy chủ không nhận ảnh vừa tải'),
        findsOneWidget,
      );
      expect(inv.requests.where((r) => r.endsWith('/t1/photos')), isEmpty);
      expect(find.text('Ảnh đã gắn: 0'), findsOneWidget);
      // ảnh không phải định dạng ảnh chụp ⇒ không xin chỗ tải
      capture = () async =>
          CapturedPhoto(Uint8List.fromList([1, 2, 3, 4]), DateTime.now());
      final before = inv.presigns.length;
      await tap(t, const Key('tr_photo_all'));
      expect(find.textContaining('không đúng định dạng'), findsOneWidget);
      expect(inv.presigns.length, before);
      await done(t, c);
    },
  );

  testWidgets('máy giao hàng không có nút điều chuyển / hủy hàng', (t) async {
    final c = await home(t, shipper: true);
    expect(find.byKey(const Key('open_transfers')), findsNothing);
    expect(find.byKey(const Key('open_spoilages')), findsNothing);
    await done(t, c);
  });

  test('ngưỡng lệch 10%', () {
    expect(overThreshold(2000, 1800), isFalse); // đúng 10%
    expect(overThreshold(2000, 1799), isTrue);
    expect(overThreshold(2000, 2201), isTrue);
    expect(overThreshold(0, 5), isFalse);
  });
}
