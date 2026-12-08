'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert } from '../../../components/Alert';
import { LocationPicker } from '../../../components/LocationPicker';
import { bff } from '../../../lib/client/api';
import { dt } from '../../../lib/client/format';
import {
  APPROVAL_STATUS_VI,
  locLabel,
  qty,
  qtyDims,
  type ApprovalStatus,
  type Stocktake,
  type StocktakeLine,
} from '../../../lib/client/inventory';
import { intField, reloadOnConflict, viDay, vnd } from '../../../lib/client/purchasing';
import { useAction } from '../../../lib/client/use-action';

const base = '/api/admin/stocktakes';
type Group = 'ALL' | 'MATCHED' | 'VARIANCE' | 'UNCOUNTED';
const GROUP_VI: Record<Group, string> = {
  ALL: 'Tất cả dòng',
  MATCHED: 'Khớp',
  VARIANCE: 'Lệch',
  UNCOUNTED: 'Chưa đếm',
};
const LINE_GROUP_VI: Record<string, string> = { ...GROUP_VI, COUNTED: 'Đã đếm' };

/** 250 phần vạn ⇒ "2,5%" */
const pct = (bp: number | null) => (bp === null ? '—' : `${(bp / 100).toLocaleString('vi-VN')}%`);

/**
 * CP06 lát 7 — kiểm kê (§5.7): lập phiếu ở một vị trí (đếm mù: người đếm không thấy tồn sổ), ghi số đếm từng lô, gửi ⇒
 * trong định mức hao hụt thì tự hoàn thành, ngoài định mức chờ duyệt (người duyệt khác người đếm, theo hạn mức). Phiếu đã
 * hoàn thành chỉ Master hủy (đảo điều chỉnh).
 */
export default function StocktakesPage() {
  const [items, setItems] = useState<Stocktake[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [status, setStatus] = useState<ApprovalStatus | ''>('');
  const applied = useRef<ApprovalStatus | ''>('');
  const [open, setOpen] = useState<Stocktake | null>(null);
  const [rev, setRev] = useState(0);
  const seq = useRef(0);
  const openSeq = useRef(0);
  const a = useAction();

  const load = useCallback(async (after?: string) => {
    const my = ++seq.current;
    const p = new URLSearchParams({ limit: '50' });
    if (applied.current) p.set('status', applied.current);
    if (after) p.set('after', after);
    const r = await bff<{ items: Stocktake[]; next_after: string | null }>(`${base}?${p}`);
    if (my !== seq.current) return;
    setItems((cur) => (after ? [...cur, ...r.items] : r.items));
    setNext(r.next_after);
  }, []);
  useEffect(() => {
    void a.load(() => load());
  }, [load, a.load]);

  const apply = useCallback((x: Stocktake) => {
    setOpen(x);
    setItems((cur) => (cur.some((y) => y.id === x.id) ? cur.map((y) => (y.id === x.id ? x : y)) : [x, ...cur]));
  }, []);

  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const loc = String(f.get('location_id') ?? '');
    if (!loc) return a.setErr('Chọn vị trí cần kiểm');
    const note = String(f.get('note') ?? '').trim();
    void a.run(async () => {
      const x = await bff<Stocktake>(base, 'POST', {
        location_id: loc,
        blind: f.get('blind') === 'on',
        ...(note ? { note } : {}),
      });
      setRev((v) => v + 1);
      apply(x);
      return `Đã tạo phiếu kiểm ${x.code} — ghi số đếm bên dưới`;
    });
  }

  return (
    <>
      <div className="card">
        <h1>Kiểm kê</h1>
        <Alert text={a.err} />
        <Alert text={a.notice} kind="notice" />
        <form className="grid" onSubmit={create} key={rev} aria-label="Lập phiếu kiểm">
          <LocationPicker name="location_id" />
          <label className="row">
            <input type="checkbox" name="blind" defaultChecked /> Đếm mù (người đếm không thấy tồn sổ)
          </label>
          <label className="grow">
            Ghi chú
            <input name="note" maxLength={2000} />
          </label>
          <div className="row">
            <button type="submit" disabled={a.busy}>
              Tạo phiếu kiểm (phiếu tạm)
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>Danh sách phiếu kiểm</h2>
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
                <th>Đã đếm / tổng dòng</th>
                <th>Giá trị lệch</th>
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
                  <td>
                    {x.summary.all - x.summary.uncounted} / {x.summary.all}
                  </td>
                  <td>{x.variance_value === null ? '—' : vnd(x.variance_value)}</td>
                  <td>{dt(x.created_at)}</td>
                  <td>
                    <button
                      type="button"
                      className="secondary"
                      aria-label={`Mở phiếu kiểm ${x.code}`}
                      onClick={() =>
                        void a.load(async () => {
                          const my = ++openSeq.current; // bấm "Mở" liên tiếp ⇒ chỉ lấy phiếu bấm sau cùng
                          // lỗi của lần mở đã bị thay (bấm phiếu khác / đóng) ⇒ bỏ, không báo nhầm phiếu
                          const d = await bff<Stocktake>(`${base}/${x.id}`).catch((err: unknown) => {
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
                  <td colSpan={7} className="muted">
                    Chưa có phiếu kiểm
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
        <StocktakeDetail
          key={open.id}
          s={open}
          onChanged={apply}
          onRemoved={(id) => {
            setItems((cur) => cur.filter((y) => y.id !== id));
            setOpen(null);
            a.setNotice('Đã xóa phiếu kiểm tạm');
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

function StocktakeDetail({
  s,
  onChanged,
  onRemoved,
  onClose,
}: {
  s: Stocktake;
  onChanged: (x: Stocktake) => void;
  onRemoved: (id: string) => void;
  onClose: () => void;
}) {
  const [group, setGroup] = useState<Group>('ALL');
  const [mode, setMode] = useState<'' | 'reject' | 'cancel'>('');
  const a = useAction();
  const lines = s.lines ?? [];
  const draft = s.status === 'DRAFT';
  /** đổi nhóm liên tiếp: chỉ nhận kết quả của lần tải sau cùng (không hiện dòng của nhóm cũ dưới ô chọn nhóm mới) */
  const reloadSeq = useRef(0);
  const reload = async (g: Group = group) => {
    const n = ++reloadSeq.current;
    const x = await bff<Stocktake>(`${base}/${s.id}?group=${g}`);
    if (n === reloadSeq.current) onChanged(x);
  };
  const run = (fn: () => Promise<unknown>) => a.run(() => reloadOnConflict(fn, () => reload()));
  /** thao tác ghi trả phiếu đủ dòng ⇒ tải lại theo nhóm đang lọc */
  const after = async (x: Stocktake) => (group === 'ALL' ? onChanged(x) : reload());
  const post = (path: string, body: Record<string, unknown> = {}) =>
    bff<Stocktake>(`${base}/${s.id}${path}`, 'POST', { version: s.version, ...body });

  function count(e: FormEvent<HTMLFormElement>, l: StocktakeLine) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const g = intField(f.get('g'));
    const u = intField(f.get('u'));
    if (Number.isNaN(g) || Number.isNaN(u)) return a.setErr('Số đếm chỉ ghi số nguyên');
    const explanation = String(f.get('x') ?? '').trim();
    if (g === undefined && u === undefined && !explanation) return a.setErr('Ghi số đếm hoặc giải trình');
    void run(async () => {
      await after(
        await bff<Stocktake>(`${base}/${s.id}/lines/${l.id}`, 'PATCH', {
          version: s.version,
          ...(g !== undefined ? { counted_g: g } : {}),
          ...(u !== undefined ? { counted_units: u } : {}),
          ...(explanation ? { explanation } : {}),
        }),
      );
      return `Đã ghi số đếm lô ${l.batch.code}`;
    });
  }

  return (
    <div className="card">
      <div className="row">
        <h2 className="grow">
          Phiếu kiểm <span className="mono">{s.code}</span> — {APPROVAL_STATUS_VI[s.status]}
        </h2>
        <button type="button" className="secondary" onClick={onClose}>
          Đóng
        </button>
      </div>
      <Alert text={a.err} />
      <Alert text={a.notice} kind="notice" />
      <p>
        Vị trí: <strong>{locLabel(s.location)}</strong> · {s.blind ? 'Đếm mù' : 'Đếm thường'}
        {s.note ? ` · Ghi chú: ${s.note}` : ''}
        {s.cancel_reason ? ` · Lý do hủy: ${s.cancel_reason}` : ''}
      </p>
      <p className="muted">
        Tổng {s.summary.all} dòng · đã đếm {s.summary.all - s.summary.uncounted} · chưa đếm {s.summary.uncounted}
        {s.summary.matched !== null && ` · khớp ${s.summary.matched}`}
        {s.summary.variance !== null && ` · lệch ${s.summary.variance}`}
        {s.can_see_book && ` · giá trị lệch ${vnd(s.variance_value)} (${pct(s.variance_bp)})`}
      </p>
      {s.spoilages.length > 0 && (
        <p className="muted">
          Phiếu hủy sinh từ phiếu kiểm này:{' '}
          {s.spoilages.map((x) => `${x.code} (${APPROVAL_STATUS_VI[x.status]})`).join(', ')} — xem ở màn Hủy hàng
        </p>
      )}
      <div className="row">
        <label>
          Xem nhóm dòng
          <select
            value={group}
            onChange={(e) => {
              const g = e.target.value as Group;
              setGroup(g);
              void a.load(() => reload(g));
            }}
          >
            {(Object.keys(GROUP_VI) as Group[])
              .filter((g) => s.can_see_book || g === 'ALL' || g === 'UNCOUNTED')
              .map((g) => (
                <option key={g} value={g}>
                  {GROUP_VI[g]}
                </option>
              ))}
          </select>
        </label>
      </div>
      <div className="table-wrap mt12">
        <table>
          <thead>
            <tr>
              <th>Lô (hạn dùng)</th>
              <th>Mặt hàng</th>
              {s.can_see_book && <th>Tồn sổ</th>}
              <th>Số đếm</th>
              <th>Đã tách hủy</th>
              {s.can_see_book && <th>Lệch</th>}
              {s.can_see_book && <th>Giá trị lệch</th>}
              <th>Nhóm</th>
              <th>Giải trình</th>
              {draft && <th>Ghi số đếm</th>}
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id}>
                <td className="mono">
                  {l.batch.code} ({viDay(l.batch.expiry_date)})
                </td>
                <td>{l.sku.name}</td>
                {s.can_see_book && <td>{qty(l.book_g, l.book_units)}</td>}
                <td>{l.counted_at ? qty(l.counted_g, l.counted_units) : 'Chưa đếm'}</td>
                <td>{l.spoiled_g || l.spoiled_units ? qty(l.spoiled_g, l.spoiled_units) : '—'}</td>
                {s.can_see_book && <td>{qty(l.variance_g, l.variance_units)}</td>}
                {s.can_see_book && (
                  <td>
                    {vnd(l.variance_value)}
                    {l.within_norm === true && <span className="muted"> (trong định mức)</span>}
                  </td>
                )}
                <td>{LINE_GROUP_VI[l.group] ?? l.group}</td>
                <td>{l.explanation ?? '—'}</td>
                {draft && (
                  <td>
                    <form className="row" onSubmit={(e) => count(e, l)}>
                      {qtyDims(l.sku.sale_unit_type).g && (
                        <input
                          name="g"
                          inputMode="numeric"
                          placeholder="gam"
                          size={8}
                          aria-label={`Số gam đếm lô ${l.batch.code}`}
                        />
                      )}
                      {qtyDims(l.sku.sale_unit_type).u && (
                        <input
                          name="u"
                          inputMode="numeric"
                          placeholder={l.sku.sale_unit_type === 'PIECE_BY_WEIGHT' ? 'số quả' : 'đơn vị'}
                          size={6}
                          aria-label={`Số đơn vị đếm lô ${l.batch.code}`}
                        />
                      )}
                      <input
                        name="x"
                        maxLength={1000}
                        placeholder="giải trình"
                        aria-label={`Giải trình lô ${l.batch.code}`}
                      />
                      <button type="submit" className="secondary" disabled={a.busy}>
                        Ghi
                      </button>
                    </form>
                  </td>
                )}
              </tr>
            ))}
            {!lines.length && (
              <tr>
                <td colSpan={10} className="muted">
                  Không có dòng
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="row mt12">
        {draft && (
          <>
            <button
              type="button"
              disabled={a.busy}
              onClick={() =>
                void run(async () => {
                  const x = await post('/submit');
                  await after(x);
                  return x.status === 'COMPLETED'
                    ? `Phiếu ${s.code} trong định mức — đã hoàn thành, tồn đã điều chỉnh`
                    : `Phiếu ${s.code} ngoài định mức — đã gửi duyệt`;
                })
              }
            >
              Gửi phiếu kiểm
            </button>
            <button
              type="button"
              className="secondary"
              disabled={a.busy}
              onClick={() => {
                if (!window.confirm(`Xóa phiếu kiểm tạm ${s.code}? Phiếu hủy tạm sinh từ phiếu này cũng bị xóa.`))
                  return;
                void run(async () => {
                  await bff(`${base}/${s.id}`, 'DELETE');
                  onRemoved(s.id);
                });
              }}
            >
              Xóa phiếu tạm
            </button>
          </>
        )}
        {s.status === 'PENDING_APPROVAL' && (
          <>
            <button
              type="button"
              disabled={a.busy}
              onClick={() =>
                void run(async () => {
                  await after(await post('/approve'));
                  return `Đã duyệt phiếu kiểm ${s.code} — tồn đã điều chỉnh`;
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
        {s.status === 'COMPLETED' && (
          <button type="button" className="secondary" onClick={() => setMode(mode === 'cancel' ? '' : 'cancel')}>
            Hủy phiếu kiểm đã hoàn thành (chỉ Master Admin)…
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
              await after(await post(mode === 'reject' ? '/reject' : '/cancel', { reason }));
              setMode('');
              return mode === 'reject' ? `Đã trả ${s.code} về người tạo` : `Đã hủy ${s.code} — đảo điều chỉnh tồn`;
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
