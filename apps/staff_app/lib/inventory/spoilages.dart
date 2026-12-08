import 'package:flutter/material.dart';

import '../app_controller.dart';
import '../core/api_client.dart';
import 'common.dart';

/// lý do hủy (danh mục SPOILAGE — 0009_catalog)
const spoilageReasonLabel = {
  'DAMAGED_TRANSPORT': 'Dập khi vận chuyển',
  'OVERRIPE': 'Chín quá',
  'ROTTEN': 'Hỏng / thối',
  'EXPIRED': 'Hết hạn',
  'SUPPLIER_DEFECT': 'Lỗi từ nhà cung cấp',
  'OTHER': 'Khác',
};
const approvalStatusLabel = {
  'DRAFT': 'Phiếu tạm',
  'PENDING_APPROVAL': 'Chờ duyệt',
  'COMPLETED': 'Hoàn thành',
  'CANCELLED': 'Đã hủy',
};

/// Ô tìm lô có tồn ở một vị trí + chọn lô + ghi lượng (dùng khi tạo phiếu và khi thêm dòng).
class BatchPicker extends StatefulWidget {
  const BatchPicker({
    super.key,
    required this.api,
    required this.locationId,
    required this.onPicked,
    required this.button,
    this.busy = false,
  });
  final ReceivingApi api;
  final String? locationId;
  final bool busy;
  final String button;

  /// lô + lượng (gam, đơn vị) đã kiểm là số ⇒ người gọi gửi lên; ném FormatException khi thiếu
  final Future<bool> Function(String batchId, int? g, int? u) onPicked;

  @override
  State<BatchPicker> createState() => _BatchPickerState();
}

class _BatchPickerState extends State<BatchPicker> {
  final _q = TextEditingController();
  final _g = TextEditingController();
  final _u = TextEditingController();
  List<Map<String, dynamic>> _rows = [];
  String? _batch;
  String? _error;
  int _seq = 0;
  int _rev = 0;

  @override
  void didUpdateWidget(BatchPicker old) {
    super.didUpdateWidget(old);
    // đổi vị trí ⇒ kết quả tìm cũ không còn đúng
    if (old.locationId != widget.locationId) {
      _seq++;
      _rows = [];
      _batch = null;
      _rev++;
    }
  }

  @override
  void dispose() {
    _q.dispose();
    _g.dispose();
    _u.dispose();
    super.dispose();
  }

  Future<void> _search() async {
    final loc = widget.locationId;
    final q = _q.text.trim();
    if (loc == null) {
      setState(() => _error = 'Chọn vị trí trước');
      return;
    }
    if (q.isEmpty) return;
    final my = ++_seq;
    try {
      final r = await widget.api.items(
        '/admin/stock?location_id=$loc&q=${Uri.encodeQueryComponent(q)}&limit=50',
      );
      if (!mounted || my != _seq) return;
      setState(() {
        _rows = r;
        _batch = r.length == 1
            ? (r.first['batch'] as Map)['id'] as String
            : null;
        _error = r.isEmpty
            ? 'Không có lô nào còn tồn khớp "$q" ở vị trí này'
            : null;
        _rev++;
      });
    } on ApiException catch (e) {
      if (mounted && my == _seq) setState(() => _error = e.message);
    }
  }

  Future<void> _submit() async {
    final b = _batch;
    if (b == null) {
      setState(() => _error = 'Tìm và chọn lô');
      return;
    }
    int? g;
    int? u;
    try {
      g = intField(_g);
      u = intField(_u);
    } on FormatException catch (e) {
      setState(() => _error = e.message);
      return;
    }
    if ((g ?? 0) == 0 && (u ?? 0) == 0) {
      setState(() => _error = 'Ghi khối lượng (gam) hoặc số đơn vị');
      return;
    }
    setState(() => _error = null);
    if (await widget.onPicked(b, g == 0 ? null : g, u == 0 ? null : u) &&
        mounted) {
      setState(() {
        _g.clear();
        _u.clear();
      });
    }
  }

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      Row(
        children: [
          Expanded(
            child: TextField(
              key: const Key('bp_q'),
              controller: _q,
              decoration: const InputDecoration(
                labelText: 'Tìm lô có tồn (mã lô, mã hoặc tên mặt hàng)',
              ),
              onSubmitted: (_) => _search(),
            ),
          ),
          TextButton(
            key: const Key('bp_search'),
            onPressed: _search,
            child: const Text('Tìm'),
          ),
        ],
      ),
      DropdownButtonFormField<String>(
        key: Key('bp_batch_$_rev'),
        initialValue: _batch,
        isExpanded: true,
        decoration: const InputDecoration(labelText: 'Lô'),
        items: [
          for (final r in _rows)
            DropdownMenuItem(
              value: (r['batch'] as Map)['id'] as String,
              child: Text(
                '${(r['batch'] as Map)['code']} — ${(r['sku'] as Map)['name']} — ${r['blind_count'] == true ? 'đang kiểm kê mù' : 'còn ${qty(r['on_hand_g'] as num?, r['on_hand_units'] as num?)}'}',
                overflow: TextOverflow.ellipsis,
              ),
            ),
        ],
        onChanged: (v) => setState(() => _batch = v),
      ),
      Row(
        children: [
          Expanded(
            child: TextField(
              key: const Key('bp_g'),
              controller: _g,
              keyboardType: TextInputType.number,
              decoration: const InputDecoration(labelText: 'Khối lượng (gam)'),
            ),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: TextField(
              key: const Key('bp_u'),
              controller: _u,
              keyboardType: TextInputType.number,
              decoration: const InputDecoration(labelText: 'Số đơn vị'),
            ),
          ),
        ],
      ),
      if (_error != null)
        Text(
          _error!,
          key: const Key('bp_error'),
          style: TextStyle(color: Theme.of(context).colorScheme.error),
        ),
      const SizedBox(height: 8),
      OutlinedButton(
        key: const Key('bp_submit'),
        onPressed: widget.busy ? null : _submit,
        child: Text(widget.button),
      ),
    ],
  );
}

/// Hủy hàng trên máy (CP06 lát 8 — §5.9): chọn vị trí + lý do + lô hỏng ⇒ phiếu tạm ⇒ chụp ảnh ⇒ gửi duyệt. Phiếu tạm /
/// chờ duyệt của nơi đặt máy hiện ở dưới.
class SpoilagesScreen extends StatefulWidget {
  const SpoilagesScreen({super.key, required this.c});
  final AppController c;

  @override
  State<SpoilagesScreen> createState() => _SpoilagesScreenState();
}

class _SpoilagesScreenState extends State<SpoilagesScreen> {
  late final api = ReceivingApi(widget.c);
  List<Map<String, dynamic>> _locations = [];
  List<Map<String, dynamic>> _drafts = [];
  List<Map<String, dynamic>> _pending = [];
  String? _location;
  String _reason = 'ROTTEN';
  final _note = TextEditingController();
  bool _busy = false;
  bool _loadFailed = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _note.dispose();
    super.dispose();
  }

  int _seq = 0;

  Future<void> _load() async {
    final seq = ++_seq;
    final s = widget.c.session;
    final where = s?.warehouseId != null
        ? 'warehouse_id=${s!.warehouseId}'
        : 'store_id=${s?.storeId}';
    try {
      final r = await Future.wait([
        api.items('/admin/locations?$where'),
        api.items('/admin/spoilages?status=DRAFT&limit=50'),
        api.items('/admin/spoilages?status=PENDING_APPROVAL&limit=50'),
      ]);
      if (!mounted || seq != _seq) return;
      // chỉ phiếu ở các vị trí của nơi đặt máy (tài khoản có thể có phạm vi rộng hơn, ví dụ Master)
      final ids = r[0].map((l) => l['id']).toSet();
      bool here(Map<String, dynamic> d) =>
          ids.contains((d['location'] as Map?)?['id']);
      setState(() {
        _locations = r[0]
            .where((l) => l['type'] != 'IN_TRANSIT' && l['archived_at'] == null)
            .toList();
        // vị trí đã chọn không còn trong danh sách ⇒ bỏ chọn; chỉ một vị trí ⇒ chọn sẵn
        if (!_locations.any((l) => l['id'] == _location)) _location = null;
        if (_locations.length == 1) {
          _location = _locations.first['id'] as String;
        }
        _drafts = r[1].where(here).toList();
        _pending = r[2].where(here).toList();
        _loadFailed = false;
        _error = null;
      });
    } on ApiException catch (e) {
      if (mounted && seq == _seq) {
        setState(() {
          _error = e.message;
          _loadFailed = true;
        });
      }
    } catch (_) {
      if (mounted && seq == _seq) {
        setState(() {
          _error = 'Không tải được vị trí / phiếu hủy — thử lại';
          _loadFailed = true;
        });
      }
    }
  }

  Future<void> _open(String id) async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => SpoilageScreen(c: widget.c, id: id),
      ),
    );
    if (mounted) await _load();
  }

  Future<bool> _create(String batch, int? g, int? u) async {
    if (_busy) return false;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final note = _note.text.trim();
      final r = await api.call('POST', '/admin/spoilages', {
        'location_id': _location,
        'reason_code': _reason,
        if (note.isNotEmpty) 'note': note,
        'lines': [
          {'batch_id': batch, 'qty_g': ?g, 'qty_units': ?u},
        ],
      });
      if (!mounted) return true;
      _note.clear();
      setState(() => _busy = false);
      await _open(r['id'] as String);
      return true;
    } on ApiException catch (e) {
      if (mounted) setState(() => _error = e.message);
      return false;
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Widget _tile(Map<String, dynamic> d) => ListTile(
    key: Key('sp_item_${d['code']}'),
    title: Text(
      '${d['code']} — ${spoilageReasonLabel[d['reason']] ?? d['reason']}',
    ),
    subtitle: Text(
      '${approvalStatusLabel[d['status']] ?? ''} · ${locName(d['location'])} · ${d['line_count'] ?? 0} dòng · ${(d['photos'] as List?)?.length ?? 0} ảnh',
    ),
    trailing: const Icon(Icons.chevron_right),
    onTap: () => _open(d['id'] as String),
  );

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('Hủy hàng hỏng')),
    body: SafeArea(
      child: PageScroll(
        children: [
          Messages(prefix: 'sp_start', error: _error),
          if (_loadFailed)
            TextButton(
              key: const Key('sp_start_retry'),
              onPressed: _load,
              child: const Text('Thử lại'),
            ),
          DropdownButtonFormField<String>(
            key: Key('sp_location_${_locations.length}'),
            initialValue: _location,
            decoration: const InputDecoration(labelText: 'Vị trí có hàng hỏng'),
            items: [
              for (final l in _locations)
                DropdownMenuItem(
                  value: l['id'] as String,
                  child: Text('${l['code']} — ${l['name']}'),
                ),
            ],
            onChanged: (v) => setState(() => _location = v),
          ),
          DropdownButtonFormField<String>(
            key: const Key('sp_reason'),
            initialValue: _reason,
            decoration: const InputDecoration(labelText: 'Lý do hủy'),
            items: [
              for (final e in spoilageReasonLabel.entries)
                DropdownMenuItem(value: e.key, child: Text(e.value)),
            ],
            onChanged: (v) => setState(() => _reason = v ?? 'ROTTEN'),
          ),
          TextField(
            key: const Key('sp_note'),
            controller: _note,
            maxLength: 2000,
            decoration: const InputDecoration(labelText: 'Ghi chú (nếu có)'),
          ),
          BatchPicker(
            api: api,
            locationId: _location,
            busy: _busy,
            button: 'Tạo phiếu hủy tạm với lô này',
            onPicked: _create,
          ),
          const SizedBox(height: 24),
          Text(
            'Phiếu tạm đang dở',
            style: Theme.of(context).textTheme.titleMedium,
          ),
          if (_drafts.isEmpty) const Text('Không có phiếu tạm'),
          for (final d in _drafts) _tile(d),
          const SizedBox(height: 16),
          Text(
            'Đang chờ duyệt',
            style: Theme.of(context).textTheme.titleMedium,
          ),
          if (_pending.isEmpty) const Text('Không có phiếu chờ duyệt'),
          for (final d in _pending) _tile(d),
        ],
      ),
    ),
  );
}

/// Một phiếu hủy: thêm / xóa dòng, chụp ảnh (cả phiếu hoặc từng dòng — bắt buộc ít nhất một ảnh), gửi duyệt, xóa phiếu tạm.
class SpoilageScreen extends StatefulWidget {
  const SpoilageScreen({super.key, required this.c, required this.id});
  final AppController c;
  final String id;

  @override
  State<SpoilageScreen> createState() => _SpoilageScreenState();
}

class _SpoilageScreenState extends DocState<SpoilageScreen> {
  @override
  AppController get c => widget.c;

  String get _base => '/admin/spoilages/${widget.id}';

  @override
  Future<Map<String, dynamic>> fetch() => api.call('GET', _base);

  List<Map<String, dynamic>> get _lines =>
      ((doc?['lines'] as List?) ?? const []).cast<Map<String, dynamic>>();

  Future<void> _photo(String? lineId, String label) => act(() async {
    final id = await captureAndUpload(c, api);
    if (id == null) return null;
    return api.call('POST', '$_base/photos', {
      'version': doc!['version'],
      'file_id': id,
      'line_id': ?lineId,
    });
  }, 'Đã gắn ảnh $label');

  Future<bool> _addLine(String batch, int? g, int? u) async {
    var ok = false;
    await act(() async {
      final d = await api.call('POST', '$_base/lines', {
        'version': doc!['version'],
        'batch_id': batch,
        'qty_g': ?g,
        'qty_units': ?u,
      });
      ok = true;
      return d;
    }, 'Đã thêm dòng');
    return ok;
  }

  Future<void> _remove() async {
    if (!await confirm(
      context,
      title: 'Xóa phiếu tạm?',
      body: 'Phiếu ${doc!['code']} và các ảnh đã gắn sẽ bị bỏ.',
      yes: 'Xóa phiếu',
      keyPrefix: 'sp_remove',
    )) {
      return;
    }
    if (busy) return;
    setState(() => busy = true);
    try {
      await api.call('DELETE', _base);
      if (mounted) Navigator.of(context).pop();
    } on ApiException catch (e) {
      if (mounted) setState(() => error = e.message);
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final d = doc;
    final status = d?['status'] as String?;
    // máy chủ chỉ cho NGƯỜI TẠO sửa phiếu tạm; phiếu sinh từ kiểm kê không thêm / bớt dòng ở đây
    final draft =
        status == 'DRAFT' &&
        d?['stocktake'] == null &&
        (d?['created_by'] as Map?)?['id'] == c.session?.staff.userId;
    final photos = ((d?['photos'] as List?) ?? const [])
        .cast<Map<String, dynamic>>();
    return Scaffold(
      appBar: AppBar(
        title: Text(
          d == null
              ? 'Phiếu hủy'
              : 'Phiếu ${d['code']} — ${approvalStatusLabel[status] ?? ''}',
        ),
      ),
      body: SafeArea(
        child: d == null
            ? loading('sp')
            : PageScroll(
                children: [
                  Text(
                    'Vị trí: ${locName(d['location'])} · Lý do: ${spoilageReasonLabel[d['reason']] ?? d['reason']}',
                  ),
                  if ((d['note'] as String?)?.isNotEmpty == true)
                    Text('Ghi chú: ${d['note']}'),
                  if (d['stocktake'] != null)
                    Text(
                      'Sinh từ phiếu kiểm kê ${(d['stocktake'] as Map)['code']}',
                    ),
                  if (status == 'DRAFT' && !draft)
                    const Text(
                      'Phiếu tạm này chỉ người lập sửa / gửi được (phiếu từ kiểm kê: sửa ở màn kiểm kê)',
                      key: Key('sp_readonly'),
                    ),
                  Messages(prefix: 'sp', error: error, notice: notice),
                  const SizedBox(height: 8),
                  for (final (i, l) in _lines.indexed)
                    Card(
                      key: Key('sp_line_${i + 1}'),
                      child: ListTile(
                        title: Text(
                          '${i + 1}. ${(l['sku'] as Map)['name']} — lô ${(l['batch'] as Map)['code']}',
                        ),
                        subtitle: Text(
                          '${qty(l['qty_g'] as num?, l['qty_units'] as num?)} · ${photos.where((p) => p['line_id'] == l['id']).length} ảnh của dòng',
                        ),
                        trailing: draft
                            ? Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  IconButton(
                                    key: Key('sp_photo_${i + 1}'),
                                    tooltip: 'Chụp ảnh dòng ${i + 1}',
                                    icon: const Icon(
                                      Icons.photo_camera_outlined,
                                    ),
                                    onPressed: busy
                                        ? null
                                        : () => _photo(
                                            l['id'] as String,
                                            'cho dòng ${i + 1}',
                                          ),
                                  ),
                                  IconButton(
                                    key: Key('sp_del_${i + 1}'),
                                    tooltip: 'Xóa dòng ${i + 1}',
                                    icon: const Icon(Icons.delete_outline),
                                    onPressed: busy || _lines.length < 2
                                        ? null
                                        : () => act(
                                            () => api.call(
                                              'DELETE',
                                              '$_base/lines/${l['id']}?version=${d['version']}',
                                            ),
                                            'Đã xóa dòng ${i + 1}',
                                          ),
                                  ),
                                ],
                              )
                            : null,
                      ),
                    ),
                  Text(
                    'Ảnh đã gắn: ${photos.length}',
                    key: const Key('sp_photo_count'),
                  ),
                  if (draft) ...[
                    OutlinedButton.icon(
                      key: const Key('sp_photo_all'),
                      onPressed: busy
                          ? null
                          : () => _photo(null, 'cho cả phiếu'),
                      icon: const Icon(Icons.photo_camera_outlined),
                      label: const Text('Chụp ảnh cho cả phiếu'),
                    ),
                    const Divider(height: 32),
                    Text(
                      'Thêm dòng',
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
                    BatchPicker(
                      api: api,
                      locationId: (d['location'] as Map)['id'] as String,
                      busy: busy,
                      button: 'Thêm dòng',
                      onPicked: _addLine,
                    ),
                    const SizedBox(height: 16),
                    FilledButton(
                      key: const Key('sp_submit'),
                      onPressed: busy || photos.isEmpty
                          ? null
                          : () => act(
                              () => api.call('POST', '$_base/submit', {
                                'version': d['version'],
                              }),
                              'Đã gửi duyệt',
                            ),
                      child: Text(
                        photos.isEmpty
                            ? 'Gửi duyệt (cần ít nhất một ảnh)'
                            : 'Gửi duyệt',
                      ),
                    ),
                    TextButton(
                      key: const Key('sp_remove'),
                      onPressed: busy ? null : _remove,
                      child: const Text('Xóa phiếu tạm'),
                    ),
                  ],
                  if (status == 'COMPLETED')
                    const Text('Phiếu đã hoàn thành — hàng đã trừ khỏi tồn'),
                ],
              ),
      ),
    );
  }
}
