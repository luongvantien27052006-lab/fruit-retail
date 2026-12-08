import 'package:flutter/material.dart';

import '../app_controller.dart';
import '../core/api_client.dart';
import '../inventory/common.dart' show captureAndUpload;

/// 14620 ⇒ "14,62 ki-lô-gam"; dưới 1 ki-lô-gam ⇒ "620 gam"
String grams(num? g) {
  if (g == null) return '—';
  if (g.abs() < 1000) return '${g.toInt()} gam';
  final kg = (g / 1000).toStringAsFixed(3).replaceFirst(RegExp(r'\.?0+$'), '');
  return '${kg.replaceAll('.', ',')} ki-lô-gam';
}

const qcLabel = {
  'PASS': 'Đạt hết',
  'PARTIAL': 'Đạt một phần',
  'FAIL': 'Không đạt',
};
const statusLabel = {
  'DRAFT': 'Phiếu tạm',
  'COMPLETED': 'Hoàn thành',
  'CANCELLED': 'Đã hủy',
};

/// Gọi API phiếu nhận bằng phiên của nhân viên trên máy (cùng API web quản lý — NC-34). Phiên chết / máy bị thu hồi ⇒
/// trả về màn đăng nhập (`sessionLost`).
class ReceivingApi {
  ReceivingApi(this.c);
  final AppController c;

  Future<Map<String, dynamic>> call(
    String method,
    String path, [
    Object? body,
  ]) async {
    final id = c.identity;
    final s = c.session;
    if (id == null || s == null) {
      throw ApiException(401, 'AUTHENTICATION_REQUIRED', 'Cần đăng nhập');
    }
    try {
      return await c.api.authed(id, s, method, path, body: body);
    } on ApiException catch (e) {
      if (e.sessionEnded || e.deviceGone) c.sessionLost(e, s);
      rethrow;
    }
  }

  Future<List<Map<String, dynamic>>> items(String path) async =>
      ((await call('GET', path))['items'] as List).cast<Map<String, dynamic>>();
}

/// Màn bắt đầu nhận hàng (máy tính bảng ở kho tổng — CP05 lát 6b): chọn nhà cung cấp + vị trí trong kho ⇒ tạo phiếu tạm.
/// Phiếu tạm đang dở của kho hiện ở dưới để mở lại.
class ReceivingStartScreen extends StatefulWidget {
  const ReceivingStartScreen({super.key, required this.c});
  final AppController c;

  @override
  State<ReceivingStartScreen> createState() => _ReceivingStartScreenState();
}

class _ReceivingStartScreenState extends State<ReceivingStartScreen> {
  late final api = ReceivingApi(widget.c);
  List<Map<String, dynamic>> _suppliers = [];
  List<Map<String, dynamic>> _locations = [];
  List<Map<String, dynamic>> _drafts = [];
  String? _supplier;
  String? _location;
  final _invoice = TextEditingController();
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _invoice.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final wh = widget.c.session?.warehouseId;
    try {
      final r = await Future.wait([
        api.items('/admin/suppliers?limit=500'),
        api.items('/admin/locations?warehouse_id=$wh'),
        api.items('/admin/receipts?status=DRAFT&limit=50'),
      ]);
      if (!mounted) return;
      setState(() {
        _suppliers = r[0].where((s) => s['archived_at'] == null).toList();
        _locations = r[1].where((l) => l['type'] != 'IN_TRANSIT').toList();
        _drafts = r[2];
        _loadFailed = false;
      });
    } on ApiException catch (e) {
      if (mounted) {
        setState(() {
          _error = e.message;
          _loadFailed = true;
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _error = 'Không tải được danh sách nhà cung cấp / vị trí — thử lại';
          _loadFailed = true;
        });
      }
    }
  }

  /// tải lỗi ⇒ hiện nút "Thử lại" (review flutter 6b vòng 2)
  bool _loadFailed = false;

  Future<void> _create() async {
    if (_busy) return;
    if (_supplier == null || _location == null) {
      setState(() => _error = 'Chọn nhà cung cấp và vị trí nhận');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final inv = _invoice.text.trim();
      final r = await api.call('POST', '/admin/receipts', {
        'supplier_id': _supplier,
        'location_id': _location,
        if (inv.isNotEmpty) 'invoice_ref': inv,
      });
      if (!mounted) return;
      await Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => ReceiptScreen(c: widget.c, id: r['id'] as String),
        ),
      );
      if (mounted) await _load();
    } on ApiException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Nhận hàng từ nhà cung cấp')),
      body: SafeArea(
        child: _Scroll(
          children: [
            if (_error != null)
              Text(
                _error!,
                key: const Key('rcv_error'),
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            if (_loadFailed)
              TextButton(
                key: const Key('rcv_start_retry'),
                onPressed: () {
                  setState(() => _error = null);
                  _load();
                },
                child: const Text('Thử lại'),
              ),
            DropdownButtonFormField<String>(
              key: const Key('rcv_supplier'),
              initialValue: _supplier,
              decoration: const InputDecoration(labelText: 'Nhà cung cấp'),
              items: [
                for (final s in _suppliers)
                  DropdownMenuItem(
                    value: s['id'] as String,
                    child: Text('${s['code']} — ${s['name']}'),
                  ),
              ],
              onChanged: (v) => setState(() => _supplier = v),
            ),
            DropdownButtonFormField<String>(
              key: const Key('rcv_location'),
              initialValue: _location,
              decoration: const InputDecoration(
                labelText: 'Vị trí nhận trong kho',
              ),
              items: [
                for (final l in _locations)
                  DropdownMenuItem(
                    value: l['id'] as String,
                    child: Text('${l['code']} — ${l['name']}'),
                  ),
              ],
              onChanged: (v) => setState(() => _location = v),
            ),
            TextField(
              key: const Key('rcv_invoice'),
              controller: _invoice,
              maxLength: 64,
              decoration: const InputDecoration(
                labelText: 'Số hóa đơn / phiếu giao của nhà cung cấp (nếu có)',
              ),
            ),
            const SizedBox(height: 8),
            FilledButton(
              key: const Key('rcv_create'),
              onPressed: _busy ? null : _create,
              child: const Text('Bắt đầu phiếu nhận'),
            ),
            const SizedBox(height: 24),
            Text(
              'Phiếu tạm đang dở',
              style: Theme.of(context).textTheme.titleMedium,
            ),
            if (_drafts.isEmpty) const Text('Không có phiếu tạm'),
            for (final d in _drafts)
              ListTile(
                key: Key('rcv_draft_${d['id']}'),
                title: Text('${d['code']} — ${(d['supplier'] as Map)['name']}'),
                subtitle: Text(
                  '${d['line_count']} dòng · ${(d['location'] as Map)['name']}',
                ),
                trailing: const Icon(Icons.chevron_right),
                onTap: () async {
                  await Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) =>
                          ReceiptScreen(c: widget.c, id: d['id'] as String),
                    ),
                  );
                  if (mounted) await _load();
                },
              ),
          ],
        ),
      ),
    );
  }
}

/// Một phiếu nhận trên máy tính bảng: thêm dòng (thùng, cân cả bì nhập tay — NC-33, đếm, độ chín, kiểm hàng), xóa dòng,
/// hoàn thành ⇒ hiện mã lô để in / ghi lên thùng. Không có ô giá nhập (nhân viên kho không có quyền giá — lô "chờ giá").
class ReceiptScreen extends StatefulWidget {
  const ReceiptScreen({super.key, required this.c, required this.id});
  final AppController c;
  final String id;

  @override
  State<ReceiptScreen> createState() => _ReceiptScreenState();
}

class _ReceiptScreenState extends State<ReceiptScreen> {
  late final api = ReceivingApi(widget.c);
  Map<String, dynamic>? _r;
  List<Map<String, dynamic>> _containers = [];
  List<Map<String, dynamic>> _found = [];
  Map<String, dynamic>? _sku;
  String? _container;
  String _qc = 'PASS';
  int? _ripeness;
  final _q = TextEditingController();
  final _crates = TextEditingController();
  final _gross = TextEditingController();
  final _units = TextEditingController();
  final _rejectG = TextEditingController();
  final _rejectU = TextEditingController();
  final _reason = TextEditingController();

  /// đổi sau mỗi lần thêm dòng ⇒ ô nhập trống lại (không mang cân của dòng trước)
  int _formRev = 0;
  bool _busy = false;
  String? _error;
  String? _notice;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    for (final t in [
      _q,
      _crates,
      _gross,
      _units,
      _rejectG,
      _rejectU,
      _reason,
    ]) {
      t.dispose();
    }
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final r = await api.call('GET', '/admin/receipts/${widget.id}');
      final ct = await api.items('/admin/container-types');
      if (mounted) {
        setState(() {
          _r = r;
          _photos = ((r['photos'] as List?) ?? const []).length;
          _containers = ct;
          _error = null;
        });
      }
    } on ApiException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) {
        setState(() => _error = 'Không đọc được dữ liệu phiếu — thử lại');
      }
    }
  }

  /// thao tác ghi: chặn bấm đúp; xung đột phiên bản (người khác vừa sửa) ⇒ tải lại rồi báo
  Future<void> _act(
    Future<Map<String, dynamic>?> Function() fn,
    String done,
  ) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    try {
      final r = await fn();
      if (mounted && r != null) {
        setState(() {
          _r = r;
          if (r['photos'] is List) _photos = (r['photos'] as List).length;
          _notice = done;
        });
      }
    } on ApiException catch (e) {
      if (e.code == 'VERSION_CONFLICT') await _load();
      if (mounted) {
        setState(
          () => _error = e.code == 'VERSION_CONFLICT'
              ? '${e.message} — đã tải lại phiếu, kiểm rồi làm lại'
              : e.message,
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  int _searchSeq = 0;

  /// số ảnh đã gắn (chi tiết / gắn ảnh trả danh sách; các thao tác khác không kèm ⇒ giữ số cũ)
  int _photos = 0;

  Future<void> _photo(String role, String label) => _act(() async {
    final id = await captureAndUpload(widget.c, api, kind: 'PHOTO_RECEIPT');
    if (id == null) return null;
    return api.call('POST', '/admin/receipts/${widget.id}/photos', {
      'version': _r!['version'],
      'file_id': id,
      'role': role,
    });
  }, 'Đã gắn ảnh $label');

  Future<void> _search() async {
    final q = _q.text.trim();
    if (q.isEmpty) return;
    final my = ++_searchSeq;
    try {
      final r = await api.items(
        '/admin/skus?q=${Uri.encodeQueryComponent(q)}&limit=20',
      );
      if (mounted && my == _searchSeq) {
        setState(() {
          // combo / dịch vụ không nhận hàng từ nhà cung cấp
          _found = r
              .where(
                (s) =>
                    s['archived_at'] == null &&
                    s['stock_base'] != 'NONE' &&
                    s['sale_unit_type'] != 'BUNDLE',
              )
              .toList();
          _sku = _found.length == 1 ? _found.first : null;
        });
      }
    } on ApiException catch (e) {
      if (mounted) setState(() => _error = e.message);
    }
  }

  /// "Tịnh ≈ 14,62 ki-lô-gam (cả bì 15,22 ki-lô-gam − 3 thùng × 200 gam)" — null khi chưa có cân
  String? _netPreview() {
    final gross = _int(_gross);
    if (gross == null) return null;
    final crates = _int(_crates) ?? 0;
    final c = _containers.where((x) => x['id'] == _container);
    final tare = c.isEmpty ? 0 : (c.first['tare_g'] as num).toInt();
    final net = gross - crates * tare;
    if (net < 0) return 'Cả bì nhỏ hơn số thùng × bì — kiểm lại số cân';
    return 'Tịnh ≈ ${grams(net)} (cả bì ${grams(gross)} − $crates thùng × ${grams(tare)})';
  }

  int? _int(TextEditingController t) {
    final s = t.text.trim().replaceAll(' ', '');
    if (s.isEmpty) return null;
    return int.tryParse(s);
  }

  Future<void> _addLine() async {
    final r = _r;
    if (r == null) return;
    if (_sku == null) {
      setState(() => _error = 'Tìm và chọn mặt hàng');
      return;
    }
    final nums = [_crates, _gross, _units, _rejectG, _rejectU];
    if (nums.any((t) => t.text.trim().isNotEmpty && _int(t) == null)) {
      setState(
        () => _error = 'Số thùng / khối lượng / số đếm chỉ ghi số nguyên',
      );
      return;
    }
    // chọn loại thùng mà không ghi số thùng ⇒ bì bị tính là hàng; ghi số thùng mà không chọn loại ⇒ bì 0 (review 6b I1)
    final crates = _int(_crates) ?? 0;
    if (_container != null && crates <= 0) {
      setState(() => _error = 'Đã chọn loại thùng — ghi số thùng để trừ bì');
      return;
    }
    if (_container == null && crates > 0) {
      setState(() => _error = 'Ghi số thùng thì chọn loại thùng để trừ bì');
      return;
    }
    final line = <String, Object?>{
      'sku_id': _sku!['id'],
      'container_type_id': _container,
      'containers': crates,
      if (_int(_gross) != null) 'gross_g': _int(_gross),
      if (_int(_units) != null) 'units': _int(_units),
      if (_ripeness != null) 'ripeness_stage': _ripeness,
      'qc_result': _qc,
      if (_qc == 'PARTIAL') 'rejected_g': _int(_rejectG) ?? 0,
      if (_qc == 'PARTIAL') 'rejected_units': _int(_rejectU) ?? 0,
      if (_qc != 'PASS' && _reason.text.trim().isNotEmpty)
        'reject_reason': _reason.text.trim(),
    };
    await _act(() async {
      final x = await api.call('POST', '/admin/receipts/${widget.id}/lines', {
        'version': r['version'],
        'line': line,
      });
      // dòng mới ⇒ ô nhập trống lại (chỉ khi màn còn mở — ô nhập đã bị hủy nếu người dùng rời màn)
      if (mounted) {
        for (final t in [
          _crates,
          _gross,
          _units,
          _rejectG,
          _rejectU,
          _reason,
        ]) {
          t.clear();
        }
        _qc = 'PASS';
        _ripeness = null;
        _formRev++;
      }
      return x;
    }, 'Đã thêm dòng');
  }

  @override
  Widget build(BuildContext context) {
    final r = _r;
    final lines = ((r?['lines'] as List?) ?? const [])
        .cast<Map<String, dynamic>>();
    final draft = r?['status'] == 'DRAFT';
    return Scaffold(
      appBar: AppBar(
        title: Text(
          r == null
              ? 'Phiếu nhận'
              : 'Phiếu ${r['code']} — ${statusLabel[r['status']] ?? ''}',
        ),
      ),
      body: SafeArea(
        child: r == null
            ? Center(
                child: _error != null && _r == null
                    ? Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(_error!, key: const Key('rcv_error')),
                          TextButton(
                            key: const Key('rcv_retry'),
                            onPressed: _load,
                            child: const Text('Thử lại'),
                          ),
                        ],
                      )
                    : _error != null
                    ? Text(_error!, key: const Key('rcv_error'))
                    : const CircularProgressIndicator(),
              )
            : _Scroll(
                children: [
                  Text(
                    'Nhà cung cấp: ${(r['supplier'] as Map)['name']} · Vị trí: ${(r['location'] as Map)['name']}',
                  ),
                  if (_error != null)
                    Text(
                      _error!,
                      key: const Key('rcv_error'),
                      style: TextStyle(
                        color: Theme.of(context).colorScheme.error,
                      ),
                    ),
                  if (_notice != null)
                    Text(_notice!, key: const Key('rcv_notice')),
                  const SizedBox(height: 8),
                  for (final l in lines)
                    Card(
                      key: Key('rcv_line_${l['line_no']}'),
                      child: ListTile(
                        title: Text(
                          '${l['line_no']}. ${(l['sku'] as Map)['name']}',
                        ),
                        subtitle: Text(
                          '${l['containers']} thùng × ${grams(l['container_tare_g'] as num?)} · cả bì ${grams(l['gross_g'] as num?)} · '
                          'tịnh ${grams(l['net_g'] as num?)} · ${qcLabel[l['qc_result']] ?? ''} · nhận ${grams(l['accepted_g'] as num?)}'
                          '${(l['accepted_units'] as num? ?? 0) > 0 ? ' / ${l['accepted_units']} đơn vị' : ''}'
                          '${l['batch'] != null ? '\nMã lô: ${(l['batch'] as Map)['code']}' : ''}',
                        ),
                        trailing: draft
                            ? IconButton(
                                key: Key('rcv_del_${l['line_no']}'),
                                tooltip: 'Xóa dòng ${l['line_no']}',
                                icon: const Icon(Icons.delete_outline),
                                onPressed: _busy
                                    ? null
                                    : () => _act(
                                        () => api.call(
                                          'DELETE',
                                          '/admin/receipts/${widget.id}/lines/${l['id']}?version=${r['version']}',
                                        ),
                                        'Đã xóa dòng ${l['line_no']}',
                                      ),
                              )
                            : null,
                      ),
                    ),
                  if (lines.isEmpty) const Text('Chưa có dòng hàng'),
                  // ảnh thùng hàng / chứng từ giao (NC-43) — chỉ chụp trực tiếp, gắn khi phiếu còn tạm
                  Text(
                    'Ảnh đã gắn: $_photos',
                    key: const Key('rcv_photo_count'),
                  ),
                  if (draft)
                    Wrap(
                      spacing: 8,
                      children: [
                        OutlinedButton.icon(
                          key: const Key('rcv_photo_doc'),
                          onPressed: _busy
                              ? null
                              : () => _photo('DOCUMENT', 'chứng từ giao'),
                          icon: const Icon(Icons.receipt_long_outlined),
                          label: const Text('Chụp chứng từ giao'),
                        ),
                        OutlinedButton.icon(
                          key: const Key('rcv_photo_goods'),
                          onPressed: _busy
                              ? null
                              : () => _photo('GOODS', 'thùng hàng'),
                          icon: const Icon(Icons.photo_camera_outlined),
                          label: const Text('Chụp thùng hàng'),
                        ),
                      ],
                    ),
                  if (draft) ...[
                    const Divider(height: 32),
                    Text(
                      'Thêm dòng hàng',
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            key: const Key('rcv_sku_q'),
                            controller: _q,
                            decoration: const InputDecoration(
                              labelText: 'Tìm mặt hàng (mã / tên)',
                            ),
                            onSubmitted: (_) => _search(),
                          ),
                        ),
                        TextButton(
                          key: const Key('rcv_sku_search'),
                          onPressed: _search,
                          child: const Text('Tìm'),
                        ),
                      ],
                    ),
                    DropdownButtonFormField<String>(
                      key: Key('rcv_sku_$_formRev${_found.length}'),
                      initialValue: _sku?['id'] as String?,
                      decoration: const InputDecoration(labelText: 'Mặt hàng'),
                      items: [
                        for (final s in _found)
                          DropdownMenuItem(
                            value: s['id'] as String,
                            child: Text('${s['sku_code']} — ${s['name']}'),
                          ),
                      ],
                      onChanged: (v) => setState(
                        () => _sku = _found.firstWhere((s) => s['id'] == v),
                      ),
                    ),
                    DropdownButtonFormField<String?>(
                      key: Key('rcv_container_$_formRev'),
                      initialValue: _container,
                      decoration: const InputDecoration(
                        labelText: 'Loại thùng / sọt (bì tự điền theo loại)',
                      ),
                      items: [
                        const DropdownMenuItem<String?>(
                          value: null,
                          child: Text('(không dùng thùng chuẩn)'),
                        ),
                        for (final c in _containers)
                          DropdownMenuItem<String?>(
                            value: c['id'] as String,
                            child: Text(
                              '${c['name']} — bì ${grams(c['tare_g'] as num?)}',
                            ),
                          ),
                      ],
                      onChanged: (v) => setState(() => _container = v),
                    ),
                    TextField(
                      key: const Key('rcv_crates'),
                      controller: _crates,
                      keyboardType: TextInputType.number,
                      onChanged: (_) => setState(() {}),
                      decoration: const InputDecoration(labelText: 'Số thùng'),
                    ),
                    TextField(
                      key: const Key('rcv_gross'),
                      controller: _gross,
                      keyboardType: TextInputType.number,
                      onChanged: (_) => setState(() {}),
                      decoration: const InputDecoration(
                        labelText:
                            'Cân cả bì (gam, ví dụ 15220) — đọc số trên cân bàn',
                      ),
                    ),
                    TextField(
                      key: const Key('rcv_units'),
                      controller: _units,
                      keyboardType: TextInputType.number,
                      decoration: InputDecoration(
                        labelText: _sku?['stock_base'] == 'COUNT'
                            ? 'Số quả / cái đếm được (bắt buộc với mặt hàng này)'
                            : 'Số quả / cái đếm được (nếu có)',
                      ),
                    ),
                    DropdownButtonFormField<int?>(
                      key: Key('rcv_ripe_$_formRev'),
                      initialValue: _ripeness,
                      decoration: const InputDecoration(labelText: 'Độ chín'),
                      items: [
                        const DropdownMenuItem<int?>(
                          value: null,
                          child: Text('(không theo dõi)'),
                        ),
                        for (final x in [1, 2, 3, 4, 5])
                          DropdownMenuItem<int?>(
                            value: x,
                            child: Text('Mức $x'),
                          ),
                      ],
                      onChanged: (v) => setState(() => _ripeness = v),
                    ),
                    DropdownButtonFormField<String>(
                      key: Key('rcv_qc_$_formRev'),
                      initialValue: _qc,
                      decoration: const InputDecoration(
                        labelText: 'Kết quả kiểm hàng',
                      ),
                      items: [
                        for (final e in qcLabel.entries)
                          DropdownMenuItem(value: e.key, child: Text(e.value)),
                      ],
                      onChanged: (v) => setState(() => _qc = v ?? 'PASS'),
                    ),
                    if (_qc == 'PARTIAL') ...[
                      TextField(
                        key: const Key('rcv_reject_g'),
                        controller: _rejectG,
                        keyboardType: TextInputType.number,
                        decoration: const InputDecoration(
                          labelText: 'Khối lượng loại ra (gam)',
                        ),
                      ),
                      TextField(
                        key: const Key('rcv_reject_u'),
                        controller: _rejectU,
                        keyboardType: TextInputType.number,
                        decoration: const InputDecoration(
                          labelText: 'Số đơn vị loại ra',
                        ),
                      ),
                    ],
                    if (_qc != 'PASS')
                      TextField(
                        key: const Key('rcv_reason'),
                        controller: _reason,
                        maxLength: 500,
                        decoration: const InputDecoration(
                          labelText: 'Lý do loại ra (dập, úng…)',
                        ),
                      ),
                    const SizedBox(height: 8),
                    // xem trước khối lượng tịnh trước khi thêm (bắt sai bì / quên số thùng — review 6b I1)
                    if (_netPreview() != null)
                      Text(_netPreview()!, key: const Key('rcv_net_preview')),
                    OutlinedButton(
                      key: const Key('rcv_add'),
                      onPressed: _busy ? null : _addLine,
                      child: const Text('Thêm dòng'),
                    ),
                    const SizedBox(height: 16),
                    FilledButton(
                      key: const Key('rcv_complete'),
                      onPressed: _busy || lines.isEmpty
                          ? null
                          : () async {
                              // hoàn thành không quay lại được (chỉ Master Admin hủy) ⇒ hỏi lại
                              final ok = await showDialog<bool>(
                                context: context,
                                builder: (d) => AlertDialog(
                                  title: const Text('Hoàn thành phiếu?'),
                                  content: Text(
                                    'Tạo ${lines.where((l) => l['qc_result'] != 'FAIL').length} lô và ghi nhập kho. '
                                    'Sau khi hoàn thành không sửa được; chỉ Master Admin hủy được.',
                                  ),
                                  actions: [
                                    TextButton(
                                      key: const Key('rcv_complete_no'),
                                      onPressed: () =>
                                          Navigator.of(d).pop(false),
                                      child: const Text('Chưa'),
                                    ),
                                    FilledButton(
                                      key: const Key('rcv_complete_yes'),
                                      onPressed: () =>
                                          Navigator.of(d).pop(true),
                                      child: const Text('Hoàn thành'),
                                    ),
                                  ],
                                ),
                              );
                              if (ok != true) return;
                              await _act(
                                () => api.call(
                                  'POST',
                                  '/admin/receipts/${widget.id}/complete',
                                  {'version': r['version']},
                                ),
                                'Đã hoàn thành phiếu — ghi mã lô lên thùng',
                              );
                            },
                      child: const Text(
                        'Hoàn thành phiếu (tạo lô, ghi nhập kho)',
                      ),
                    ),
                  ],
                ],
              ),
      ),
    );
  }
}

/// Cột cuộn được, dựng HẾT ô nhập ngay (form ngắn): cửa sổ nhỏ / màn máy tính bảng xoay ngang vẫn tìm thấy nút ở cuối
/// (ListView chỉ dựng phần đang thấy).
class _Scroll extends StatelessWidget {
  const _Scroll({required this.children});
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
