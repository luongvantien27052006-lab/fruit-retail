'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { bff } from '../lib/client/api';
import { dt } from '../lib/client/format';
import {
  APPROVAL_STATUS_VI,
  locLabel,
  qty,
  qtyDims,
  type ApprovalStatus,
  type StockLog,
  type StockRow,
} from '../lib/client/inventory';
import { intField, reloadOnConflict, vnd } from '../lib/client/purchasing';
import { useAction } from '../lib/client/use-action';
import { Alert } from './Alert';
import { LocationPicker } from './LocationPicker';
import { PhotoList } from './PhotoList';

export interface StockLogKind {
  /** đường dẫn API, ví dụ "/api/admin/spoilages" */
  base: string;
  title: string;
  /** "phiếu hủy" / "phiếu dùng nội bộ" */
  noun: string;
  reasonLabel: string;
  reasons: Record<string, string>;
  /** web lập được phiếu (phiếu hủy bắt buộc ảnh chụp từ ứng dụng ⇒ không lập trên web) */
  canCreate: boolean;
  /** phiếu tạm lý do "lỗi từ nhà cung cấp" chuyển được thành phiếu trả (chỉ phiếu hủy — lát 7b) */
  convertReason?: string;
  /** tên trường lý do khi tạo: reason_code (hủy) / purpose (dùng nội bộ) */
  reasonField: 'reason_code' | 'purpose';
  intro: string;
}

/**
 * CP06 lát 7 — màn chung phiếu hủy hàng / phiếu dùng nội bộ: danh sách theo trạng thái, xem dòng + ảnh, duyệt / trả về
 * (người duyệt khác người tạo, trong hạn mức — API kiểm), hủy phiếu đã hoàn thành (Master — đảo phát sinh), xóa phiếu tạm.
 */
export function StockLogPage({ kind }: { kind: StockLogKind }) {
  const [items, setItems] = useState<StockLog[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [status, setStatus] = useState<ApprovalStatus | ''>('PENDING_APPROVAL');
  const applied = useRef<ApprovalStatus | ''>('PENDING_APPROVAL');
  const [open, setOpen] = useState<StockLog | null>(null);
  const [rev, setRev] = useState(0);
  const seq = useRef(0);
  const openSeq = useRef(0);
  const a = useAction();

  const load = useCallback(
    async (after?: string) => {
      const my = ++seq.current;
      const p = new URLSearchParams({ limit: '50' });
      if (applied.current) p.set('status', applied.current);
      if (after) p.set('after', after);
      const r = await bff<{ items: StockLog[]; next_after: string | null }>(`${kind.base}?${p}`);
      if (my !== seq.current) return;
      setItems((cur) => (after ? [...cur, ...r.items] : r.items));
      setNext(r.next_after);
    },
    [kind.base],
  );
  useEffect(() => {
    void a.load(() => load());
  }, [load, a.load]);

  const apply = useCallback((x: StockLog) => {
    setOpen(x);
    setItems((cur) =>
      cur.some((y) => y.id === x.id)
        ? cur.map((y) => (y.id === x.id ? { ...x, line_count: x.lines?.length ?? y.line_count } : y))
        : [{ ...x, line_count: x.lines?.length }, ...cur],
    );
  }, []);

  return (
    <>
      <div className="card">
        <h1>{kind.title}</h1>
        <p className="muted">{kind.intro}</p>
        <Alert text={a.err} />
        <Alert text={a.notice} kind="notice" />
        {kind.canCreate && (
          <CreateForm
            key={rev}
            kind={kind}
            onCreated={(x) => {
              setRev((v) => v + 1);
              apply(x);
              a.setNotice(`Đã tạo ${kind.noun} ${x.code} (phiếu tạm) — kiểm rồi gửi duyệt`);
            }}
          />
        )}
      </div>

      <div className="card">
        <h2>Danh sách {kind.noun}</h2>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            applied.current = status;
            void a.load(() => load());
          }}
        >
          <label>
            Trạng thái
            <select value={status} onChange={(e) => setStatus(e.target.value as ApprovalStatus | '')}>
              <option value="">Tất cả</option>
              {(Object.keys(APPROVAL_STATUS_VI) as ApprovalStatus[]).map((s) => (
                <option key={s} value={s}>
                  {APPROVAL_STATUS_VI[s]}
                </option>
              ))}
            </select>
          </label>
          <button type="submit">Lọc</button>
        </form>
        <div className="table-wrap mt12">
          <table>
            <thead>
              <tr>
                <th>Mã phiếu</th>
                <th>Trạng thái</th>
                <th>Vị trí</th>
                <th>{kind.reasonLabel}</th>
                <th>Số dòng</th>
                <th>Tổng giá trị</th>
                <th>Người tạo</th>
                <th>Tạo lúc</th>
                <th>
                  <span className="sr-only">Thao tác</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((x) => (
                <tr key={x.id} className={x.status === 'CANCELLED' ? 'archived' : undefined}>
                  <td className="mono">{x.code}</td>
                  <td>{APPROVAL_STATUS_VI[x.status]}</td>
                  <td>{locLabel(x.location)}</td>
                  <td>{kind.reasons[x.reason] ?? x.reason}</td>
                  <td>{x.line_count ?? '—'}</td>
                  <td>{x.total_value === null ? '—' : vnd(x.total_value)}</td>
                  <td>{x.created_by.name ?? '—'}</td>
                  <td>{dt(x.created_at)}</td>
                  <td>
                    <button
                      type="button"
                      className="secondary"
                      aria-label={`Mở ${kind.noun} ${x.code}`}
                      onClick={() =>
                        void a.load(async () => {
                          const my = ++openSeq.current; // bấm "Mở" liên tiếp ⇒ chỉ lấy phiếu bấm sau cùng
                          // lỗi của lần mở đã bị thay (bấm phiếu khác / đóng) ⇒ bỏ, không báo nhầm phiếu
                          const d = await bff<StockLog>(`${kind.base}/${x.id}`).catch((err: unknown) => {
                            if (my === openSeq.current) throw err;
                            return null;
                          });
                          if (d && my === openSeq.current) setOpen(d);
                        })
                      }
                    >
                      Mở
                    </button>
                  </td>
                </tr>
              ))}
              {!items.length && (
                <tr>
                  <td colSpan={9} className="muted">
                    Không có {kind.noun} phù hợp
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {next && (
          <button type="button" className="secondary" disabled={a.busy} onClick={() => void a.run(() => load(next))}>
            Xem thêm
          </button>
        )}
      </div>

      {open && (
        <LogDetail
          key={open.id}
          kind={kind}
          r={open}
          onChanged={apply}
          onRemoved={(id, msg) => {
            setItems((cur) => cur.filter((y) => y.id !== id));
            setOpen(null);
            a.setNotice(msg ?? `Đã xóa ${kind.noun} tạm`);
          }}
          onClose={() => {
            openSeq.current++; // yêu cầu mở còn treo không mở lại khung vừa đóng
            setOpen(null);
          }}
        />
      )}
    </>
  );
}

function CreateForm({ kind, onCreated }: { kind: StockLogKind; onCreated: (x: StockLog) => void }) {
  const [bq, setBq] = useState('');
  const [found, setFound] = useState<StockRow[]>([]);
  const [loc, setLoc] = useState('');
  const [batch, setBatch] = useState('');
  const [reason, setReason] = useState('');
  const a = useAction();

  async function search() {
    const q = bq.trim();
    setBatch('');
    if (!loc) return a.setErr('Chọn vị trí trước rồi tìm lô có tồn ở vị trí đó');
    // chỉ lô đang có tồn ở đúng vị trí đã chọn (không lập phiếu cho lô không có ở đó)
    const p = new URLSearchParams({ location_id: loc, limit: '50' });
    if (q) p.set('q', q);
    setFound((await bff<{ items: StockRow[] }>(`/api/admin/stock?${p}`)).items);
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const loc = String(f.get('location_id') ?? '');
    if (!loc) return a.setErr('Chọn vị trí');
    if (!reason) return a.setErr(`Chọn ${kind.reasonLabel.toLowerCase()}`);
    if (!batch) return a.setErr('Tìm và chọn lô');
    const g = intField(f.get('g'));
    const u = intField(f.get('u'));
    if (Number.isNaN(g) || Number.isNaN(u)) return a.setErr('Khối lượng / số đơn vị chỉ ghi số nguyên');
    if (!g && !u) return a.setErr('Ghi khối lượng (gam) hoặc số đơn vị');
    const note = String(f.get('note') ?? '').trim();
    const recipient = String(f.get('recipient') ?? '').trim();
    void a.run(async () => {
      onCreated(
        await bff<StockLog>(kind.base, 'POST', {
          location_id: loc,
          [kind.reasonField]: reason,
          ...(note ? { note } : {}),
          ...(recipient ? { recipient } : {}),
          lines: [{ batch_id: batch, ...(g ? { qty_g: g } : {}), ...(u ? { qty_units: u } : {}) }],
        }),
      );
    });
  }

  return (
    <form className="mt12" onSubmit={submit} aria-label={`Lập ${kind.noun}`}>
      <h2>Lập {kind.noun}</h2>
      <Alert text={a.err} />
      <div className="grid">
        <LocationPicker
          name="location_id"
          onChange={(id) => {
            setLoc(id);
            setFound([]);
            setBatch('');
          }}
        />
        <label>
          {kind.reasonLabel}
          <select value={reason} onChange={(e) => setReason(e.target.value)} required>
            <option value="">— chọn —</option>
            {Object.entries(kind.reasons).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        {kind.reasonField === 'purpose' && (
          <label>
            Người nhận (biếu tặng / nhân viên dùng)
            <input name="recipient" maxLength={200} />
          </label>
        )}
        <label className="grow">
          Ghi chú
          <input name="note" maxLength={2000} />
        </label>
      </div>
      <div className="row">
        <label className="grow">
          Tìm lô có tồn ở vị trí (mã lô, mã hoặc tên mặt hàng — để trống để xem tất cả)
          <input
            maxLength={64}
            value={bq}
            onChange={(e) => setBq(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void a.load(search);
              }
            }}
          />
        </label>
        <button type="button" className="secondary" onClick={() => void a.load(search)}>
          Tìm
        </button>
        <label className="grow">
          Lô
          <select value={batch} onChange={(e) => setBatch(e.target.value)}>
            <option value="">— chọn —</option>
            {found.map((b) => (
              <option key={b.batch.id} value={b.batch.id}>
                {b.batch.code} — {b.sku.name} (tồn {qty(b.on_hand_g, b.on_hand_units)})
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="grid">
        {qtyDims(found.find((x) => x.batch.id === batch)?.sku.sale_unit_type).g && (
          <label>
            Khối lượng (gam) — hàng cân
            <input name="g" inputMode="numeric" />
          </label>
        )}
        {qtyDims(found.find((x) => x.batch.id === batch)?.sku.sale_unit_type).u && (
          <label>
            Số đơn vị — hàng đếm / quả theo cân
            <input name="u" inputMode="numeric" />
          </label>
        )}
      </div>
      <div className="row">
        <button type="submit" disabled={a.busy}>
          Tạo phiếu tạm
        </button>
      </div>
    </form>
  );
}

function LogDetail({
  kind,
  r,
  onChanged,
  onRemoved,
  onClose,
}: {
  kind: StockLogKind;
  r: StockLog;
  onChanged: (x: StockLog) => void;
  onRemoved: (id: string, msg?: string) => void;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<'' | 'reject' | 'cancel'>('');
  const a = useAction();
  const lines = r.lines ?? [];
  const run = (fn: () => Promise<unknown>) =>
    a.run(() => reloadOnConflict(fn, async () => onChanged(await bff<StockLog>(`${kind.base}/${r.id}`))));
  const post = (path: string, body: Record<string, unknown> = {}) =>
    bff<StockLog>(`${kind.base}/${r.id}${path}`, 'POST', { version: r.version, ...body });
  const lineLabel = (id: string) => {
    const i = lines.findIndex((l) => l.id === id);
    return i < 0 ? '?' : `${i + 1} — lô ${lines[i]?.batch.code ?? ''}`;
  };

  return (
    <div className="card">
      <div className="row">
        <h2 className="grow">
          {kind.noun[0]?.toUpperCase()}
          {kind.noun.slice(1)} <span className="mono">{r.code}</span> — {APPROVAL_STATUS_VI[r.status]}
        </h2>
        <button type="button" className="secondary" onClick={onClose}>
          Đóng
        </button>
      </div>
      <Alert text={a.err} />
      <Alert text={a.notice} kind="notice" />
      <p>
        Vị trí: <strong>{locLabel(r.location)}</strong> · {kind.reasonLabel}:{' '}
        <strong>{kind.reasons[r.reason] ?? r.reason}</strong>
        {r.recipient ? ` · Người nhận: ${r.recipient}` : ''}
        {r.note ? ` · Ghi chú: ${r.note}` : ''}
        {r.cancel_reason ? ` · Lý do hủy: ${r.cancel_reason}` : ''}
      </p>
      <p className="muted">
        Người tạo: {r.created_by.name ?? '—'} · Tạo lúc {dt(r.created_at)}
        {r.submitted_at ? ` · Gửi duyệt lúc ${dt(r.submitted_at)}` : ''}
        {r.completed_at ? ` · Hoàn thành lúc ${dt(r.completed_at)}` : ''}
        {r.stocktake ? ` · Sinh từ phiếu kiểm ${r.stocktake.code}` : ''}
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Dòng</th>
              <th>Lô</th>
              <th>Mặt hàng</th>
              <th>Lượng</th>
              <th>Giá trị</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={l.id}>
                <td>{i + 1}</td>
                <td className="mono">{l.batch.code}</td>
                <td>{l.sku.name}</td>
                <td>{qty(l.qty_g, l.qty_units)}</td>
                <td>{l.value_amount === null ? '—' : vnd(l.value_amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>
        Tổng giá trị:{' '}
        <strong>{r.total_value === null ? 'chưa tính (lô chờ giá hoặc chưa gửi)' : vnd(r.total_value)}</strong>
      </p>
      <h3>Ảnh</h3>
      <PhotoList photos={r.photos} base={`${kind.base}/${r.id}/photos`} lineLabel={lineLabel} />

      <div className="row mt12">
        {r.status === 'DRAFT' && (
          <>
            <button
              type="button"
              disabled={a.busy || !lines.length}
              onClick={() =>
                void run(async () => {
                  const x = await post('/submit');
                  onChanged(x);
                  return x.status === 'COMPLETED' ? 'Đã gửi — trong hạn mức, phiếu tự hoàn thành' : 'Đã gửi duyệt';
                })
              }
            >
              Gửi duyệt (chỉ người tạo)
            </button>
            <button
              type="button"
              className="secondary"
              disabled={a.busy}
              onClick={() => {
                if (!window.confirm(`Xóa ${kind.noun} tạm ${r.code}?`)) return;
                void run(async () => {
                  await bff(`${kind.base}/${r.id}`, 'DELETE');
                  onRemoved(r.id);
                });
              }}
            >
              Xóa phiếu tạm
            </button>
            {kind.convertReason && r.reason === kind.convertReason && !r.stocktake && (
              <button
                type="button"
                className="secondary"
                disabled={a.busy || !lines.length}
                onClick={() => {
                  if (
                    !window.confirm(
                      `Chuyển ${r.code} thành phiếu trả nhà cung cấp? Phiếu hủy tạm sẽ bị xóa, ảnh chuyển sang phiếu trả.`,
                    )
                  )
                    return;
                  void run(async () => {
                    const x = await bff<{ supplier_return: { code: string } }>(
                      `${kind.base}/${r.id}/to-supplier-return`,
                      'POST',
                      {
                        version: r.version,
                      },
                    );
                    onRemoved(
                      r.id,
                      `Đã chuyển ${r.code} thành phiếu trả ${x.supplier_return.code} (phiếu tạm) — kiểm và hoàn thành ở màn Trả nhà cung cấp`,
                    );
                  });
                }}
              >
                Chuyển thành phiếu trả nhà cung cấp
              </button>
            )}
          </>
        )}
        {r.status === 'PENDING_APPROVAL' && (
          <>
            <button
              type="button"
              disabled={a.busy}
              onClick={() =>
                void run(async () => {
                  onChanged(await post('/approve'));
                  return `Đã duyệt ${kind.noun} ${r.code} — đã trừ tồn`;
                })
              }
            >
              Duyệt
            </button>
            <button type="button" className="secondary" onClick={() => setMode(mode === 'reject' ? '' : 'reject')}>
              Trả về người tạo…
            </button>
          </>
        )}
        {r.status === 'COMPLETED' && (
          <button type="button" className="secondary" onClick={() => setMode(mode === 'cancel' ? '' : 'cancel')}>
            Hủy phiếu đã hoàn thành (chỉ Master Admin)…
          </button>
        )}
      </div>
      {mode && (
        <form
          className="row mt12"
          onSubmit={(e) => {
            e.preventDefault();
            const reason = String(new FormData(e.currentTarget).get('reason') ?? '').trim();
            if (reason.length < 3) return a.setErr('Ghi lý do (tối thiểu 3 ký tự)');
            void run(async () => {
              onChanged(await post(mode === 'reject' ? '/reject' : '/cancel', { reason }));
              setMode('');
              return mode === 'reject' ? `Đã trả ${r.code} về người tạo` : `Đã hủy ${r.code} — hàng quay lại tồn`;
            });
          }}
        >
          <label className="grow">
            {mode === 'reject' ? 'Lý do trả về' : 'Lý do hủy'}
            <input name="reason" maxLength={500} required />
          </label>
          <button type="submit" disabled={a.busy}>
            Xác nhận
          </button>
        </form>
      )}
    </div>
  );
}
