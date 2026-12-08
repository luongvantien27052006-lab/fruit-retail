import 'package:flutter/material.dart';

import '../app_controller.dart';
import '../core/api_client.dart';
import 'common.dart';
import 'spoilages.dart' show approvalStatusLabel;

/// Chiều số lượng khi đếm theo kiểu bán (máy chủ `stocktakes.service.ts` dims): hàng đếm ⇒ chỉ số đơn vị; hàng cân theo
/// quả ⇒ gam + số quả; hàng cân khác ⇒ chỉ gam.
({bool g, bool u}) countDims(Object? saleUnitType) => switch (saleUnitType) {
  'WEIGHT' || 'PACK_VARIABLE' => (g: true, u: false),
  'PIECE_BY_WEIGHT' => (g: true, u: true),
  _ => (g: false, u: true),
};

/// Kiểm kê trên máy (CP06 lát 8b — §5.7): phiếu tạm của nơi đặt máy để đếm tiếp; tạo phiếu mới cho một vị trí (mặc định
/// đếm mù — không thấy tồn sổ).
class StocktakesScreen extends StatefulWidget {
  const StocktakesScreen({super.key, required this.c});
  final AppController c;

  @override
  State<StocktakesScreen> createState() => _StocktakesScreenState();
}

class _StocktakesScreenState extends State<StocktakesScreen> {
  late final api = ReceivingApi(widget.c);
  List<Map<String, dynamic>> _locations = [];
  List<Map<String, dynamic>> _drafts = [];
  String? _location;
  bool _blind = true;
  bool _busy = false;
  bool _loadFailed = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final s = widget.c.session;
    final where = s?.warehouseId != null
        ? 'warehouse_id=${s!.warehouseId}'
        : 'store_id=${s?.storeId}';
    try {
      final r = await Future.wait([
        api.items('/admin/locations?$where'),
        api.items('/admin/stocktakes?status=DRAFT&limit=50'),
      ]);
      if (!mounted) return;
      setState(() {
        _locations = r[0]
            .where((l) => l['type'] != 'IN_TRANSIT' && l['archived_at'] == null)
            .toList();
        if (!_locations.any((l) => l['id'] == _location)) _location = null;
        if (_locations.length == 1) {
          _location = _locations.first['id'] as String;
        }
        final ids = _locations.map((l) => l['id']).toSet();
        _drafts = r[1]
            .where((d) => ids.contains((d['location'] as Map?)?['id']))
            .toList();
        _loadFailed = false;
        _error = null;
      });
    } on ApiException catch (e) {
      if (mounted) {
        setState(() {
          _error = e.code == 'ACTION_FORBIDDEN'
              ? 'Tài khoản của bạn không có quyền kiểm kê'
              : e.message;
          _loadFailed = true;
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _error = 'Không tải được vị trí / phiếu kiểm kê — thử lại';
          _loadFailed = true;
        });
      }
    }
  }

  Future<void> _open(String id) async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => StocktakeScreen(c: widget.c, id: id),
      ),
    );
    if (mounted) await _load();
  }

  Future<void> _create() async {
    if (_busy) return;
    if (_location == null) {
      setState(() => _error = 'Chọn vị trí cần kiểm');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    String? id;
    try {
      final r = await api.call('POST', '/admin/stocktakes', {
        'location_id': _location,
        'blind': _blind,
      });
      id = r['id'] as String;
    } on ApiException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
    if (id != null && mounted) await _open(id);
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('Kiểm kê')),
    body: SafeArea(
      child: PageScroll(
        children: [
          Messages(prefix: 'st_start', error: _error),
          if (_loadFailed)
            TextButton(
              key: const Key('st_start_retry'),
              onPressed: _load,
              child: const Text('Thử lại'),
            ),
          DropdownButtonFormField<String>(
            key: Key('st_location_${_locations.length}'),
            initialValue: _location,
            decoration: const InputDecoration(labelText: 'Vị trí cần kiểm'),
            items: [
              for (final l in _locations)
                DropdownMenuItem(
                  value: l['id'] as String,
                  child: Text('${l['code']} — ${l['name']}'),
                ),
            ],
            onChanged: (v) => setState(() => _location = v),
          ),
          SwitchListTile(
            key: const Key('st_blind'),
            value: _blind,
            onChanged: (v) => setState(() => _blind = v),
            title: const Text('Đếm mù (không hiện tồn sổ khi đếm)'),
          ),
          FilledButton(
            key: const Key('st_create'),
            onPressed: _busy ? null : _create,
            child: const Text('Tạo phiếu kiểm kê (mọi lô còn tồn ở vị trí)'),
          ),
          const SizedBox(height: 24),
          Text(
            'Phiếu kiểm đang đếm',
            style: Theme.of(context).textTheme.titleMedium,
          ),
          if (_drafts.isEmpty) const Text('Không có phiếu đang đếm'),
          for (final d in _drafts)
            ListTile(
              key: Key('st_item_${d['code']}'),
              title: Text('${d['code']} — ${locName(d['location'])}'),
              subtitle: Text(
                'Đã đếm ${(d['summary'] as Map?)?['all'] == null ? '—' : ((d['summary'] as Map)['all'] as num) - ((d['summary'] as Map)['uncounted'] as num)}'
                ' / ${(d['summary'] as Map?)?['all'] ?? '—'} lô'
                '${d['blind'] == true ? ' · đếm mù' : ''}',
              ),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => _open(d['id'] as String),
            ),
        ],
      ),
    ),
  );
}

class _CountInputs {
  final g = TextEditingController();
  final u = TextEditingController();
  final note = TextEditingController();
  void dispose() {
    g.dispose();
    u.dispose();
    note.dispose();
  }
}

/// Một phiếu kiểm kê: đếm từng lô (gam / số đơn vị theo kiểu bán), giải trình, bỏ lô khỏi phiếu, gửi duyệt. Đếm mù ⇒ không
/// hiện tồn sổ và lệch cho tới khi gửi.
class StocktakeScreen extends StatefulWidget {
  const StocktakeScreen({super.key, required this.c, required this.id});
  final AppController c;
  final String id;

  @override
  State<StocktakeScreen> createState() => _StocktakeScreenState();
}

class _StocktakeScreenState extends DocState<StocktakeScreen> {
  @override
  AppController get c => widget.c;
  final _inputs = <String, _CountInputs>{};

  String get _base => '/admin/stocktakes/${widget.id}';

  @override
  Future<Map<String, dynamic>> fetch() => api.call('GET', _base);

  @override
  void dispose() {
    for (final x in _inputs.values) {
      x.dispose();
    }
    super.dispose();
  }

  _CountInputs _in(String id) => _inputs.putIfAbsent(id, _CountInputs.new);

  List<Map<String, dynamic>> get _lines =>
      ((doc?['lines'] as List?) ?? const []).cast<Map<String, dynamic>>();

  Future<void> _count(Map<String, dynamic> l, int no) => act(() async {
    final x = _in(l['id'] as String);
    final dim = countDims((l['sku'] as Map)['sale_unit_type']);
    final g = dim.g ? intField(x.g) : null;
    final u = dim.u ? intField(x.u) : null;
    final note = x.note.text.trim();
    if (g == null && u == null) {
      if (note.isEmpty) {
        throw FormatException(
          _countLocked(l)
              ? 'Ghi giải trình của dòng $no'
              : dim.g
              ? 'Ghi số cân được (gam) của dòng $no'
              : 'Ghi số đếm được của dòng $no',
        );
      }
    } else if (dim.g && g == null) {
      throw FormatException('Ghi số cân được (gam) của dòng $no');
    }
    // hàng cân theo quả: bỏ trống số quả ⇒ máy chủ giữ số quả theo sổ (không tính lệch quả) — chỉ cân gam là đủ
    final d = await api.call('PATCH', '$_base/lines/${l['id']}', {
      'version': doc!['version'],
      'counted_g': ?g,
      'counted_units': ?u,
      if (note.isNotEmpty) 'explanation': note,
    });
    if (mounted) {
      x.g.clear();
      x.u.clear();
      x.note.clear();
    }
    return d;
  }, 'Đã ghi dòng $no');

  Future<void> _submit() async {
    final left = _lines.where((l) => l['counted_at'] == null).length;
    if (left > 0) {
      setState(
        () => error =
            'Còn $left lô chưa đếm — đếm hoặc bỏ khỏi phiếu trước khi gửi',
      );
      return;
    }
    if (!await confirm(
      context,
      title: 'Gửi phiếu kiểm kê?',
      body:
          'Sau khi gửi không sửa số đếm được nữa. Lệch ngoài định mức cần giải trình từng lô.',
      yes: 'Gửi',
      keyPrefix: 'st_submit',
    )) {
      return;
    }
    await act(
      () => api.call('POST', '$_base/submit', {'version': doc!['version']}),
      'Đã gửi phiếu kiểm kê',
    );
  }

  Future<void> _remove() async {
    if (!await confirm(
      context,
      title: 'Xóa phiếu kiểm kê?',
      body: 'Phiếu ${doc!['code']} và mọi số đã đếm sẽ bị bỏ.',
      yes: 'Xóa phiếu',
      keyPrefix: 'st_remove',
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
    // máy chủ chỉ cho người lập sửa / gửi phiếu kiểm tạm
    final mine = (d?['created_by'] as Map?)?['id'] == c.session?.staff.userId;
    final draft = status == 'DRAFT' && mine;
    final seeBook = d?['can_see_book'] == true;
    final summary = (d?['summary'] as Map?) ?? const {};
    return Scaffold(
      appBar: AppBar(
        title: Text(
          d == null
              ? 'Phiếu kiểm kê'
              : 'Phiếu ${d['code']} — ${approvalStatusLabel[status] ?? ''}',
        ),
      ),
      body: SafeArea(
        child: d == null
            ? loading('st')
            : PageScroll(
                children: [
                  Text(
                    'Vị trí: ${locName(d['location'])}${d['blind'] == true ? ' · đếm mù' : ''}',
                  ),
                  Text(
                    'Đã đếm ${(summary['all'] as num? ?? 0) - (summary['uncounted'] as num? ?? 0)} / ${summary['all'] ?? 0} lô',
                    key: const Key('st_progress'),
                  ),
                  if (status == 'DRAFT' && !mine)
                    const Text(
                      'Phiếu này chỉ người lập đếm / gửi được',
                      key: Key('st_readonly'),
                    ),
                  Messages(prefix: 'st', error: error, notice: notice),
                  const SizedBox(height: 8),
                  for (final (i, l) in _lines.indexed)
                    _line(context, l, i + 1, draft, seeBook),
                  if (_lines.isEmpty) const Text('Phiếu chưa có lô nào'),
                  if (draft) ...[
                    const SizedBox(height: 16),
                    FilledButton(
                      key: const Key('st_submit'),
                      onPressed: busy ? null : _submit,
                      child: const Text('Gửi phiếu kiểm kê'),
                    ),
                    TextButton(
                      key: const Key('st_remove'),
                      onPressed: busy ? null : _remove,
                      child: const Text('Xóa phiếu kiểm kê'),
                    ),
                  ],
                ],
              ),
      ),
    );
  }

  /// đếm mù + không thấy tồn sổ ⇒ số đã đếm chỉ người duyệt kiểm kê sửa được (máy chủ chặn); người đếm chỉ ghi giải trình
  bool _countLocked(Map<String, dynamic> l) =>
      l['counted_at'] != null &&
      doc?['blind'] == true &&
      doc?['can_see_book'] != true;

  Widget _line(
    BuildContext context,
    Map<String, dynamic> l,
    int no,
    bool draft,
    bool seeBook,
  ) {
    final sku = l['sku'] as Map;
    final dim = countDims(sku['sale_unit_type']);
    final counted = l['counted_at'] != null;
    final x = _in(l['id'] as String);
    return Card(
      key: Key('st_line_$no'),
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              '$no. ${sku['name']} — lô ${(l['batch'] as Map)['code']} (hạn ${viDay((l['batch'] as Map)['expiry_date'])})',
              style: Theme.of(context).textTheme.titleSmall,
            ),
            Text(
              [
                if (seeBook)
                  'Tồn sổ ${bookText(l['book_g'] as num?, l['book_units'] as num?)}',
                counted
                    ? 'Đã đếm ${qty(l['counted_g'] as num?, l['counted_units'] as num?)}'
                    : 'Chưa đếm',
                if (seeBook &&
                    (l['variance_g'] != null || l['variance_units'] != null))
                  'Lệch: ${varianceText(l['variance_g'] as num?, l['variance_units'] as num?)}'
                      '${l['within_norm'] == false ? ' (ngoài định mức)' : ''}',
                if ((l['spoiled_g'] as num? ?? 0) > 0 ||
                    (l['spoiled_units'] as num? ?? 0) > 0)
                  'Hủy ngay ${qty(l['spoiled_g'] as num?, l['spoiled_units'] as num?)}',
                if (l['explanation'] != null) 'Giải trình: ${l['explanation']}',
              ].join(' · '),
              key: Key('st_line_info_$no'),
            ),
            if (draft) ...[
              if (_countLocked(l))
                Text(
                  'Đếm mù: số đã đếm chỉ người duyệt kiểm kê sửa được — đếm nhầm thì ghi giải trình',
                  key: Key('st_locked_$no'),
                )
              else
                Row(
                  children: [
                    if (dim.g)
                      Expanded(
                        child: TextField(
                          key: Key('st_g_$no'),
                          controller: x.g,
                          keyboardType: TextInputType.number,
                          decoration: InputDecoration(
                            labelText: counted
                                ? 'Cân lại (gam)'
                                : 'Cân được (gam)',
                          ),
                        ),
                      ),
                    if (dim.g && dim.u) const SizedBox(width: 8),
                    if (dim.u)
                      Expanded(
                        child: TextField(
                          key: Key('st_u_$no'),
                          controller: x.u,
                          keyboardType: TextInputType.number,
                          decoration: InputDecoration(
                            labelText: dim.g
                                ? 'Số quả đếm được (bỏ trống nếu chỉ cân)'
                                : 'Số đếm được',
                          ),
                        ),
                      ),
                  ],
                ),
              TextField(
                key: Key('st_note_$no'),
                controller: x.note,
                maxLength: 1000,
                decoration: const InputDecoration(
                  labelText: 'Giải trình (khi lệch nhiều)',
                ),
              ),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  // dòng đã đếm khi đếm mù: máy chủ không cho bỏ (bỏ rồi thêm lại = đếm lại)
                  if (!_countLocked(l))
                    TextButton(
                      key: Key('st_drop_$no'),
                      onPressed: busy
                          ? null
                          : () => act(
                              () => api.call(
                                'DELETE',
                                '$_base/lines/${l['id']}?version=${doc!['version']}',
                              ),
                              'Đã bỏ dòng $no khỏi phiếu',
                            ),
                      child: const Text('Bỏ khỏi phiếu'),
                    ),
                  FilledButton.tonal(
                    key: Key('st_save_$no'),
                    onPressed: busy ? null : () => _count(l, no),
                    child: const Text('Ghi'),
                  ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}
