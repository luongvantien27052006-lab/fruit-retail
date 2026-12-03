import 'package:flutter/material.dart';

import '../app_controller.dart';
import '../core/api_client.dart';
import 'common.dart';

const transferStatusLabel = {
  'DRAFT': 'Phiếu tạm',
  'PICKING': 'Đang soạn hàng',
  'IN_TRANSIT': 'Đang vận chuyển',
  'RECEIVED': 'Đã nhận',
  'CLOSED': 'Đã đóng',
  'CANCELLED': 'Đã hủy',
};

/// Lệch trên 10% lượng xuất (gam hoặc số đơn vị) — cùng ngưỡng máy chủ (Tiến chốt 2026-12-02)
bool overThreshold(num shipped, num received) =>
    shipped > 0 && (shipped - received).abs() * 100 > shipped * 10;

/// Danh sách điều chuyển cần làm ở nơi đặt máy (CP06 lát 8): phiếu tạm / đang soạn có NƠI XUẤT ở đây (soạn, xuất); đang vận
/// chuyển / đã nhận có NƠI NHẬN ở đây (nhận, đóng). Quyền theo bước vẫn do máy chủ kiểm.
class TransfersScreen extends StatefulWidget {
  const TransfersScreen({super.key, required this.c});
  final AppController c;

  @override
  State<TransfersScreen> createState() => _TransfersScreenState();
}

class _TransfersScreenState extends State<TransfersScreen> {
  late final api = ReceivingApi(widget.c);
  static const _groups = [
    ('PICKING', 'Đang soạn hàng — cần xuất'),
    ('DRAFT', 'Phiếu tạm — chờ bắt đầu soạn'),
    ('IN_TRANSIT', 'Đang vận chuyển — cần nhận'),
    ('RECEIVED', 'Đã nhận — chờ đóng phiếu'),
  ];
  Map<String, List<Map<String, dynamic>>>? _lists;
  String? _error;
  int _seq = 0;

  @override
  void initState() {
    super.initState();
    _load();
  }

  /// vị trí thuộc nơi đặt máy (cửa hàng hoặc kho tổng)
  bool _here(Object? loc) {
    final s = widget.c.session;
    if (loc is! Map || s == null) return false;
    return (s.storeId != null && loc['store_id'] == s.storeId) ||
        (s.warehouseId != null && loc['warehouse_id'] == s.warehouseId);
  }

  Future<void> _load() async {
    final my = ++_seq;
    try {
      final r = await Future.wait([
        for (final g in _groups)
          api.items('/admin/transfers?status=${g.$1}&limit=100'),
      ]);
      if (!mounted || my != _seq) return;
      setState(() {
        _lists = {
          for (var i = 0; i < _groups.length; i++)
            _groups[i].$1: r[i]
                .where(
                  (t) => _here(
                    _groups[i].$1 == 'DRAFT' || _groups[i].$1 == 'PICKING'
                        ? t['from_location']
                        : t['to_location'],
                  ),
                )
                .toList(),
        };
        _error = null;
      });
    } on ApiException catch (e) {
      if (mounted && my == _seq) {
        setState(
          () => _error = e.code == 'ACTION_FORBIDDEN'
              ? 'Tài khoản của bạn không có quyền điều chuyển hàng'
              : e.message,
        );
      }
    } catch (_) {
      if (mounted && my == _seq) {
        setState(
          () => _error = 'Không tải được danh sách điều chuyển — thử lại',
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final lists = _lists;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Điều chuyển hàng'),
        actions: [
          IconButton(
            key: const Key('tr_reload'),
            tooltip: 'Tải lại',
            onPressed: _load,
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      body: SafeArea(
        child: PageScroll(
          children: [
            if (_error != null) ...[
              Text(
                _error!,
                key: const Key('tr_list_error'),
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
              TextButton(
                key: const Key('tr_list_retry'),
                onPressed: _load,
                child: const Text('Thử lại'),
              ),
            ],
            if (lists == null && _error == null)
              const Center(child: CircularProgressIndicator()),
            if (lists != null)
              for (final g in _groups) ...[
                const SizedBox(height: 12),
                Text(g.$2, style: Theme.of(context).textTheme.titleMedium),
                if (lists[g.$1]!.isEmpty) const Text('Không có phiếu'),
                for (final t in lists[g.$1]!)
                  ListTile(
                    key: Key('tr_item_${t['code']}'),
                    title: Text(
                      '${t['code']} — ${locName(t['from_location'])} → ${locName(t['to_location'])}',
                    ),
                    subtitle: Text(
                      '${transferStatusLabel[t['status']] ?? ''}'
                      '${t['overdue'] == true ? ' — QUÁ HẠN NHẬN' : ''}',
                    ),
                    trailing: const Icon(Icons.chevron_right),
                    onTap: () async {
                      await Navigator.of(context).push(
                        MaterialPageRoute<void>(
                          builder: (_) => TransferScreen(
                            c: widget.c,
                            id: t['id'] as String,
                          ),
                        ),
                      );
                      if (mounted) await _load();
                    },
                  ),
              ],
          ],
        ),
      ),
    );
  }
}

/// Ô nhập lượng của một dòng (gam + số đơn vị, lý do lệch khi nhận).
class _LineInputs {
  final g = TextEditingController();
  final u = TextEditingController();
  final reason = TextEditingController();
  void dispose() {
    g.dispose();
    u.dispose();
    reason.dispose();
  }
}

/// Một phiếu điều chuyển: bắt đầu soạn ⇒ ghi lượng xuất thực tế ⇒ xuất; nơi nhận cân / đếm lại, ghi lý do và chụp ảnh khi
/// lệch trên 10% ⇒ ghi nhận ⇒ đóng phiếu.
class TransferScreen extends StatefulWidget {
  const TransferScreen({super.key, required this.c, required this.id});
  final AppController c;
  final String id;

  @override
  State<TransferScreen> createState() => _TransferScreenState();
}

class _TransferScreenState extends DocState<TransferScreen> {
  @override
  AppController get c => widget.c;
  final _inputs = <String, _LineInputs>{};
  String? _status;

  @override
  Future<Map<String, dynamic>> fetch() =>
      api.call('GET', '/admin/transfers/${widget.id}');

  /// đổi trạng thái ⇒ ô nhập của bước cũ không mang sang bước mới
  @override
  void onDoc(Map<String, dynamic> d) {
    if (d['status'] != _status) {
      for (final x in _inputs.values) {
        x.dispose();
      }
      _inputs.clear();
      _status = d['status'] as String?;
    }
  }

  @override
  void dispose() {
    for (final x in _inputs.values) {
      x.dispose();
    }
    super.dispose();
  }

  _LineInputs _in(String lineId) =>
      _inputs.putIfAbsent(lineId, _LineInputs.new);

  List<Map<String, dynamic>> get _lines =>
      ((doc?['lines'] as List?) ?? const []).cast<Map<String, dynamic>>();

  Future<Map<String, dynamic>> _post(String path, [Map<String, Object?>? b]) =>
      api.call('POST', '/admin/transfers/${widget.id}$path', {
        'version': doc!['version'],
        ...?b,
      });

  /// lượng nhận của dòng: TỪNG ô trống ⇒ đúng lượng đã xuất của chiều đó (hàng cân theo quả chỉ ghi gam không mất số quả)
  (int, int) _received(Map<String, dynamic> l) {
    final x = _in(l['id'] as String);
    return (
      intField(x.g) ?? (l['shipped_g'] as num? ?? 0).toInt(),
      intField(x.u) ?? (l['shipped_units'] as num? ?? 0).toInt(),
    );
  }

  /// dòng có lượng xuất đã gõ nhưng chưa bấm "Ghi lượng xuất" (khác lượng đang lưu)
  List<Object?> _unsavedShipped() {
    final out = <Object?>[];
    for (final l in _lines) {
      final x = _inputs[l['id']];
      if (x == null) continue;
      int? g;
      int? u;
      try {
        g = intField(x.g);
        u = intField(x.u);
      } on FormatException {
        out.add(l['line_no']);
        continue;
      }
      if ((g != null && g != l['shipped_g']) ||
          (u != null && u != l['shipped_units'])) {
        out.add(l['line_no']);
      }
    }
    return out;
  }

  bool _lineOver(Map<String, dynamic> l) {
    try {
      final (g, u) = _received(l);
      return overThreshold(l['shipped_g'] as num? ?? 0, g) ||
          overThreshold(l['shipped_units'] as num? ?? 0, u);
    } on FormatException {
      return false;
    }
  }

  Future<void> _saveShipped(Map<String, dynamic> l) => act(() async {
    final x = _in(l['id'] as String);
    final g = intField(x.g);
    final u = intField(x.u);
    if (g == null && u == null) {
      throw const FormatException(
        'Ghi lượng xuất thực tế (gam hoặc số đơn vị)',
      );
    }
    return api.call('PATCH', '/admin/transfers/${widget.id}/lines/${l['id']}', {
      'version': doc!['version'],
      'line': {'shipped_g': ?g, 'shipped_units': ?u},
    });
  }, 'Đã ghi lượng xuất dòng ${l['line_no']}');

  Future<void> _photo(String? lineId, String label) => act(() async {
    final id = await captureAndUpload(c, api);
    if (id == null) return null;
    return _post('/photos', {'file_id': id, 'line_id': ?lineId});
  }, 'Đã gắn ảnh $label');

  Future<void> _receive() async {
    final List<Map<String, Object?>> lines;
    try {
      lines = [
        for (final l in _lines)
          () {
            final (g, u) = _received(l);
            final reason = _in(l['id'] as String).reason.text.trim();
            return <String, Object?>{
              'line_id': l['id'],
              'received_g': g,
              'received_units': u,
              if (reason.isNotEmpty) 'variance_reason': reason,
            };
          }(),
      ];
    } on FormatException catch (e) {
      setState(() => error = e.message);
      return;
    }
    if (!await confirm(
      context,
      title: 'Ghi nhận nhận hàng?',
      body:
          'Ô để trống (gam hoặc số đơn vị) được tính là nhận đúng lượng đã xuất của ô đó. Sau khi ghi nhận, hàng vào nơi nhận và không sửa được lượng.',
      yes: 'Ghi nhận',
      keyPrefix: 'tr_receive',
    )) {
      return;
    }
    await act(
      () => _post('/receive', {'lines': lines}),
      'Đã ghi nhận nhận hàng',
    );
  }

  Widget _qtyFields(Map<String, dynamic> l, String step) {
    final x = _in(l['id'] as String);
    final n = l['line_no'];
    return Row(
      children: [
        Expanded(
          child: TextField(
            key: Key('tr_${step}_g_$n'),
            controller: x.g,
            keyboardType: TextInputType.number,
            onChanged: (_) => setState(() {}),
            decoration: InputDecoration(
              labelText: step == 'ship' ? 'Xuất thực tế (gam)' : 'Nhận (gam)',
            ),
          ),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: TextField(
            key: Key('tr_${step}_u_$n'),
            controller: x.u,
            keyboardType: TextInputType.number,
            onChanged: (_) => setState(() {}),
            decoration: InputDecoration(
              labelText: step == 'ship'
                  ? 'Xuất thực tế (đơn vị)'
                  : 'Nhận (đơn vị)',
            ),
          ),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = doc;
    final status = t?['status'] as String?;
    final photos = ((t?['photos'] as List?) ?? const [])
        .cast<Map<String, dynamic>>();
    return Scaffold(
      appBar: AppBar(
        title: Text(
          t == null
              ? 'Phiếu điều chuyển'
              : 'Phiếu ${t['code']} — ${transferStatusLabel[status] ?? ''}',
        ),
      ),
      body: SafeArea(
        child: t == null
            ? loading('tr')
            : PageScroll(
                children: [
                  Text(
                    'Nơi xuất: ${locName(t['from_location'])}\nNơi nhận: ${locName(t['to_location'])}',
                  ),
                  if (t['overdue'] == true)
                    Text(
                      'Quá hạn nhận',
                      style: TextStyle(
                        color: Theme.of(context).colorScheme.error,
                      ),
                    ),
                  if ((t['note'] as String?)?.isNotEmpty == true)
                    Text('Ghi chú: ${t['note']}'),
                  Messages(prefix: 'tr', error: error, notice: notice),
                  const SizedBox(height: 8),
                  for (final l in _lines)
                    Card(
                      key: Key('tr_line_${l['line_no']}'),
                      child: Padding(
                        padding: const EdgeInsets.all(12),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            Text(
                              '${l['line_no']}. ${(l['sku'] as Map)['name']} — lô ${(l['batch'] as Map)['code']} (hạn ${viDay((l['batch'] as Map)['expiry_date'])})',
                              style: Theme.of(context).textTheme.titleSmall,
                            ),
                            Text(
                              'Yêu cầu ${qty(l['requested_g'] as num?, l['requested_units'] as num?)}'
                              ' · Xuất ${qty(l['shipped_g'] as num?, l['shipped_units'] as num?)}'
                              '${l['received_g'] != null || l['received_units'] != null ? ' · Nhận ${qty(l['received_g'] as num?, l['received_units'] as num?)}' : ''}'
                              '${l['variance_reason'] != null ? '\nLý do lệch: ${l['variance_reason']}' : ''}',
                            ),
                            if (status == 'PICKING') ...[
                              _qtyFields(l, 'ship'),
                              Align(
                                alignment: Alignment.centerRight,
                                child: TextButton(
                                  key: Key('tr_ship_save_${l['line_no']}'),
                                  onPressed: busy
                                      ? null
                                      : () => _saveShipped(l),
                                  child: const Text('Ghi lượng xuất'),
                                ),
                              ),
                            ],
                            if (status == 'IN_TRANSIT') ...[
                              _qtyFields(l, 'recv'),
                              TextField(
                                key: Key('tr_reason_${l['line_no']}'),
                                controller: _in(l['id'] as String).reason,
                                maxLength: 500,
                                decoration: const InputDecoration(
                                  labelText: 'Lý do lệch (nếu có)',
                                ),
                              ),
                              if (_lineOver(l))
                                Text(
                                  'Lệch trên 10% — bắt buộc lý do và ảnh chụp (của dòng này hoặc cả phiếu)',
                                  key: Key('tr_over_${l['line_no']}'),
                                  style: TextStyle(
                                    color: Theme.of(context).colorScheme.error,
                                  ),
                                ),
                              Align(
                                alignment: Alignment.centerRight,
                                child: TextButton.icon(
                                  key: Key('tr_photo_${l['line_no']}'),
                                  onPressed: busy
                                      ? null
                                      : () => _photo(
                                          l['id'] as String,
                                          'cho dòng ${l['line_no']}',
                                        ),
                                  icon: const Icon(Icons.photo_camera_outlined),
                                  label: Text(
                                    'Chụp ảnh dòng ${l['line_no']} (${photos.where((p) => p['line_id'] == l['id']).length})',
                                  ),
                                ),
                              ),
                            ],
                          ],
                        ),
                      ),
                    ),
                  if (_lines.isEmpty) const Text('Chưa có mặt hàng nào'),
                  const SizedBox(height: 8),
                  Text(
                    'Ảnh đã gắn: ${photos.length}',
                    key: const Key('tr_photo_count'),
                  ),
                  if (status == 'DRAFT')
                    FilledButton(
                      key: const Key('tr_start'),
                      onPressed: busy || _lines.isEmpty
                          ? null
                          : () => act(
                              () => _post('/start-picking'),
                              'Đã chuyển sang soạn hàng',
                            ),
                      child: const Text('Bắt đầu soạn hàng'),
                    ),
                  if (status == 'PICKING')
                    FilledButton(
                      key: const Key('tr_ship'),
                      onPressed: busy
                          ? null
                          : () async {
                              // lượng đã gõ mà chưa ghi ⇒ máy chủ sẽ xuất theo lượng yêu cầu — chặn, báo dòng nào
                              final unsaved = _unsavedShipped();
                              if (unsaved.isNotEmpty) {
                                setState(
                                  () => error =
                                      'Dòng ${unsaved.join(', ')}: lượng xuất đã gõ chưa ghi — bấm "Ghi lượng xuất" hoặc xóa ô rồi mới xuất hàng',
                                );
                                return;
                              }
                              if (!await confirm(
                                context,
                                title: 'Xuất hàng?',
                                body:
                                    'Dòng chưa ghi lượng xuất được tính là xuất đúng lượng yêu cầu. Hàng rời nơi xuất, sang trạng thái đang vận chuyển.',
                                yes: 'Xuất hàng',
                                keyPrefix: 'tr_ship',
                              )) {
                                return;
                              }
                              await act(() => _post('/ship'), 'Đã xuất hàng');
                            },
                      child: const Text('Xuất hàng'),
                    ),
                  if (status == 'IN_TRANSIT') ...[
                    OutlinedButton.icon(
                      key: const Key('tr_photo_all'),
                      onPressed: busy
                          ? null
                          : () => _photo(null, 'cho cả phiếu'),
                      icon: const Icon(Icons.photo_camera_outlined),
                      label: const Text('Chụp ảnh cho cả phiếu'),
                    ),
                    const SizedBox(height: 8),
                    FilledButton(
                      key: const Key('tr_receive'),
                      onPressed: busy ? null : _receive,
                      child: const Text('Ghi nhận nhận hàng'),
                    ),
                  ],
                  if (status == 'RECEIVED')
                    FilledButton(
                      key: const Key('tr_close'),
                      onPressed: busy
                          ? null
                          : () => act(() => _post('/close'), 'Đã đóng phiếu'),
                      child: const Text('Đóng phiếu'),
                    ),
                ],
              ),
      ),
    );
  }
}
