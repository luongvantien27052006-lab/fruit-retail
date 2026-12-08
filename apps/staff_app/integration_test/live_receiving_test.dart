import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:staff_app/app_controller.dart';
import 'package:staff_app/core/api_client.dart';
import 'package:staff_app/core/config.dart';
import 'package:staff_app/core/device_identity.dart';
import 'package:staff_app/main.dart';

// CP05 lát 6b — chạy THẬT trên Windows với API local, máy đặt ở KHO TỔNG (do apps/api/test-e2e/staff-app.e2e.ts điều
// phối): đăng ký bằng mã ghi danh của kho → Master kích hoạt → nhân viên kho đăng nhập → nhận hàng: tạo phiếu, thêm dòng
// 3 thùng cân cả bì 15.220 gam, hoàn thành ⇒ hiện mã lô. Ghi mã lô vào file điều phối để phía API kiểm sổ kho.
const _coord = String.fromEnvironment('COORD_DIR');
const _enroll = String.fromEnvironment('ENROLL_CODE');
const _staff = String.fromEnvironment('STAFF_CODE');
const _pin = String.fromEnvironment('STAFF_PIN');
const _supplier = String.fromEnvironment('SUPPLIER_LABEL');
const _location = String.fromEnvironment('LOCATION_LABEL');
const _sku = String.fromEnvironment('SKU_CODE');
const _container = String.fromEnvironment('CONTAINER_LABEL');
const _e2eKey = 'fruit.device_identity.v1.e2e';

Future<void> _waitFile(File f, Duration max) async {
  final end = DateTime.now().add(max);
  while (!f.existsSync()) {
    if (DateTime.now().isAfter(end)) throw StateError('hết giờ chờ ${f.path}');
    await Future<void>.delayed(const Duration(milliseconds: 300));
  }
}

Future<void> _until(
  WidgetTester t,
  Finder f, {
  Duration max = const Duration(seconds: 30),
}) async {
  final end = DateTime.now().add(max);
  while (f.evaluate().isEmpty) {
    if (DateTime.now().isAfter(end)) throw StateError('không thấy $f');
    await t.pump(const Duration(milliseconds: 200));
  }
}

Future<void> _choose(WidgetTester t, Key k, String label) async {
  await t.tap(find.byKey(k));
  await _until(t, find.text(label));
  await t.tap(find.text(label).last);
  await t.pumpAndSettle();
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets(
    'Windows thật, máy ở kho tổng: đăng ký → kích hoạt → PIN → nhận hàng → hoàn thành có mã lô',
    (t) async {
      expect(
        [
          _coord,
          _enroll,
          _staff,
          _pin,
          _supplier,
          _location,
          _sku,
          _container,
        ].every((x) => x.isNotEmpty),
        isTrue,
        reason: 'thiếu --dart-define điều phối',
      );
      final store = SecureDeviceStore(key: _e2eKey);
      await store.clear();
      final config = AppConfig.fromEnvironment();
      final c = AppController(
        api: ApiClient(base: config.apiBase),
        store: store,
        platform: Platform.isWindows ? 'windows' : 'android',
        idleLock: const Duration(minutes: 5),
      );
      try {
        await t.pumpWidget(StaffApp(controller: c));
        await c.init();
        await t.pumpAndSettle();
        await t.enterText(find.byKey(const Key('device_name')), 'Máy kho E2E');
        await t.enterText(find.byKey(const Key('enrollment_code')), _enroll);
        await t.tap(find.byKey(const Key('register')));
        await _until(t, find.byKey(const Key('pairing_code')));
        final pairing = (t.widget<SelectableText>(
          find.byKey(const Key('pairing_code')),
        )).data!;
        File(
          '$_coord/pairing.txt',
        ).writeAsStringSync('${c.identity!.deviceId}\n$pairing');
        await _waitFile(
          File('$_coord/activated.txt'),
          const Duration(seconds: 90),
        );

        await t.tap(find.byKey(const Key('to_pin')));
        await t.pumpAndSettle();
        await t.enterText(find.byKey(const Key('staff_code')), _staff);
        await t.enterText(find.byKey(const Key('pin')), _pin);
        await t.tap(find.byKey(const Key('login')));
        await _until(t, find.byKey(const Key('open_receiving')));

        await t.tap(find.byKey(const Key('open_receiving')));
        await _until(t, find.byKey(const Key('rcv_create')));
        await t.pump(
          const Duration(seconds: 1),
        ); // chờ tải nhà cung cấp / vị trí
        await _choose(t, const Key('rcv_supplier'), _supplier);
        await _choose(t, const Key('rcv_location'), _location);
        await t.tap(find.byKey(const Key('rcv_create')));
        await _until(t, find.byKey(const Key('rcv_sku_q')));

        await t.enterText(find.byKey(const Key('rcv_sku_q')), _sku);
        await t.tap(find.byKey(const Key('rcv_sku_search')));
        await t.pump(const Duration(seconds: 1));
        await _choose(t, const Key('rcv_container_0'), _container);
        await t.enterText(find.byKey(const Key('rcv_crates')), '3');
        await t.enterText(find.byKey(const Key('rcv_gross')), '15220');
        await t.ensureVisible(find.byKey(const Key('rcv_add')));
        await t.tap(find.byKey(const Key('rcv_add')));
        await _until(t, find.textContaining('tịnh 14,62 ki-lô-gam'));

        await t.ensureVisible(find.byKey(const Key('rcv_complete')));
        await t.tap(find.byKey(const Key('rcv_complete')));
        await _until(t, find.byKey(const Key('rcv_complete_yes')));
        await t.tap(find.byKey(const Key('rcv_complete_yes')));
        await _until(t, find.textContaining('Mã lô: B'));
        final text =
            find.textContaining('Mã lô: B').evaluate().first.widget as Text;
        final code = RegExp(
          r'B\d{6}-\d+',
        ).firstMatch(text.data ?? '')!.group(0)!;
        File('$_coord/done.txt').writeAsStringSync(code);
        await c.lock();
      } finally {
        await store.clear();
      }
    },
  );
}
