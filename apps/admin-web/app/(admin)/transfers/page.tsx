'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert } from '../../../components/Alert';
import { LocationPicker } from '../../../components/LocationPicker';
import { PhotoList } from '../../../components/PhotoList';
import { bff } from '../../../lib/client/api';
import { dt } from '../../../lib/client/format';
import {
  locLabel,
  qty,
  qtyDims,
  TRANSFER_STATUS_VI,
  type Transfer,
  type TransferStatus,
} from '../../../lib/client/inventory';
import { intField, reloadOnConflict, viDay } from '../../../lib/client/purchasing';
import type { Sku } from '../../../lib/client/types';
import { useAction } from '../../../lib/client/use-action';

const base = '/api/admin/transfers';

/** lượng từ hai ô (gam / số đơn vị): trả object để gửi, hoặc chuỗi lỗi */
function qtyFields(f: FormData, g: string, u: string, prefix: string): Record<string, number> | string {
  const vg = intField(f.get(g));
  const vu = intField(f.get(u));
  if (Number.isNaN(vg) || Number.isNaN(vu)) return 'Khối lượng / số đơn vị chỉ ghi số nguyên';
  const out: Record<string, number> = {};
  if (vg !== undefined) out[`${prefix}_g`] = vg;
  if (vu !== undefined) out[`${prefix}_units`] = vu;
  return out;
}

/**
 * CP06 lát 7 — điều chuyển (§5.10): phiếu tạm (chọn mặt hàng, hệ thống chọn lô theo hạn dùng) ⇒ soạn hàng (ghi lượng xuất
 * thực tế) ⇒ xuất (hàng sang vị trí đang vận chuyển của nơi nhận) ⇒ nhận (cân lại; lệch trên 10% cần lý do và ảnh chụp từ
 * ứng dụng) ⇒ đóng. Hủy có lý do; phiếu đã nhận chỉ Master hủy.
 */
export default function TransfersPage() {
  const [items, setItems] = useState<Transfer[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [status, setStatus] = useState<TransferStatus | ''>('');
  const [overdue, setOverdue] = useState(false);
  const applied = useRef<{ status: TransferStatus | ''; overdue: boolean }>({ status: '', overdue: false });
  const [open, setOpen] = useState<Transfer | null>(null);
  const [rev, setRev] = useState(0);
  const seq = useRef(0);
  const openSeq = useRef(0);
  const a = useAction();

  const load = useCallback(async (after?: string) => {
    const my = ++seq.current;
    const p = new URLSearchParams({ limit: '50' });
    if (applied.current.status) p.set('status', applied.current.status);
    if (applied.current.overdue) p.set('overdue', 'true');
    if (after) p.set('after', after);
    const r = await bff<{ items: Transfer[]; next_after: string | null }>(`${base}?${p}`);
    if (my !== seq.current) return;
    setItems((cur) => (after ? [...cur, ...r.items] : r.items));
    setNext(r.next_after);
  }, []);
  useEffect(() => {
    void a.load(() => load());
  }, [load, a.load]);

  const apply = useCallback((x: Transfer) => {
    setOpen(x);
    setItems((cur) => (cur.some((y) => y.id === x.id) ? cur.map((y) => (y.id === x.id ? x : y)) : [x, ...cur]));
  }, []);

  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const form = e.currentTarget;
    const from = String(f.get('from_location_id') ?? '');
    const to = String(f.get('to_location_id') ?? '');
    if (!from || !to) return a.setErr('Chọn nơi xuất và nơi nhận');
    if (from === to) return a.setErr('Nơi xuất và nơi nhận phải khác nhau');
    const note = String(f.get('note') ?? '').trim();
    void a.run(async () => {
      const x = await bff<Transfer>(base, 'POST', {
        from_location_id: from,
        to_location_id: to,
        ...(note ? { note } : {}),
      });
      form.reset();
      setRev((v) => v + 1);
      apply(x);
      return `Đã tạo phiếu điều chuyển ${x.code} — thêm mặt hàng bên dưới`;
    });
  }

  return (
    <>
      <div className="card">
        <h1>Điều chuyển hàng</h1>
        <Alert text={a.err} />
        <Alert text={a.notice} kind="notice" />
        <form className="grid" onSubmit={create} key={rev}>
          <LocationPicker name="from_location_id" label="Nơi xuất" />
          <LocationPicker name="to_location_id" label="Nơi nhận" />
          <label className="grow">
            Ghi chú
            <input name="note" maxLength={2000} />
          </label>
          <div className="row">
            <button type="submit" disabled={a.busy}>
              Tạo phiếu điều chuyển (phiếu tạm)
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>Danh sách phiếu điều chuyển</h2>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            applied.current = { status, overdue };
            void a.load(() => load());
          }}
        >
          <label>
            Trạng thái
            <select value={status} onChange={(e) => setStatus(e.target.value as TransferStatus | '')}>
              <option value="">Tất cả</option>
              {(Object.keys(TRANSFER_STATUS_VI) as TransferStatus[]).map((s) => (
                <option key={s} value={s}>
                  {TRANSFER_STATUS_VI[s]}
                </option>
              ))}
            </select>
          </label>
          <label className="row">
            <input type="checkbox" checked={overdue} onChange={(e) => setOverdue(e.target.checked)} /> Chỉ phiếu vận
            chuyển quá hạn
          </label>
          <button type="submit">Lọc</button>
        </form>
        <div className="table-wrap mt12">
          <table>
            <thead>
              <tr>
                <th>Mã phiếu</th>
                <th>Trạng thái</th>
                <th>Nơi xuất</th>
                <th>Nơi nhận</th>
                <th>Số dòng</th>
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
                  <td>
                    {TRANSFER_STATUS_VI[x.status]}
                    {x.overdue && <strong className="error-text"> — quá hạn</strong>}
                  </td>
                  <td>{locLabel(x.from_location)}</td>
                  <td>{locLabel(x.to_location)}</td>
                  <td>{x.lines.length}</td>
                  <td>{dt(x.created_at)}</td>
                  <td>
                    <button
                      type="button"
                      className="secondary"
                      aria-label={`Mở phiếu điều chuyển ${x.code}`}
                      onClick={() =>
                        void a.load(async () => {
                          const my = ++openSeq.current; // bấm "Mở" liên tiếp ⇒ chỉ lấy phiếu bấm sau cùng
                          // lỗi của lần mở đã bị thay (bấm phiếu khác / đóng) ⇒ bỏ, không báo nhầm phiếu
                          const d = await bff<Transfer>(`${base}/${x.id}`).catch((err: unknown) => {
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
                    Chưa có phiếu điều chuyển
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
        <TransferDetail
          key={open.id}
          t={open}
          onChanged={apply}
          onRemoved={(id) => {
            setItems((cur) => cur.filter((y) => y.id !== id));
            setOpen(null);
            a.setNotice('Đã xóa phiếu điều chuyển tạm');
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

function TransferDetail({
  t,
  onChanged,
  onRemoved,
  onClose,
}: {
  t: Transfer;
  onChanged: (x: Transfer) => void;
  onRemoved: (id: string) => void;
  onClose: () => void;
}) {
  const [sq, setSq] = useState('');
  const [found, setFound] = useState<Sku[]>([]);
  const [sku, setSku] = useState('');
  /** ô lượng xuất đã gõ mà chưa bấm Ghi ⇒ chặn xuất (xuất sẽ lấy lượng yêu cầu, bỏ số đã cân) */
  const shipRef = useRef<HTMLDivElement>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const a = useAction();
  const run = (fn: () => Promise<unknown>) =>
    a.run(() => reloadOnConflict(fn, async () => onChanged(await bff<Transfer>(`${base}/${t.id}`))));
  const post = (path: string, body: Record<string, unknown> = {}) =>
    bff<Transfer>(`${base}/${t.id}${path}`, 'POST', { version: t.version, ...body });
  const lineNo = (id: string) => String(t.lines.find((l) => l.id === id)?.line_no ?? '?');

  async function search() {
    const q = sq.trim();
    if (!q) return;
    setSku('');
    setFound((await bff<{ items: Sku[] }>(`/api/admin/skus?q=${encodeURIComponent(q)}&limit=50`)).items);
  }

  function addLine(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    if (!sku) return a.setErr('Tìm và chọn mặt hàng');
    const q = qtyFields(new FormData(form), 'g', 'u', 'requested');
    if (typeof q === 'string') return a.setErr(q);
    if (!Object.keys(q).length) return a.setErr('Ghi khối lượng (gam) hoặc số đơn vị cần chuyển');
    void run(async () => {
      onChanged(await post('/lines', { line: { sku_id: sku, ...q } }));
      form.reset();
      setSku('');
      return 'Đã thêm mặt hàng — hệ thống chọn lô theo hạn dùng ở nơi xuất';
    });
  }

  function saveShipped(e: FormEvent<HTMLFormElement>, lineId: string) {
    e.preventDefault();
    const q = qtyFields(new FormData(e.currentTarget), 'g', 'u', 'shipped');
    if (typeof q === 'string') return a.setErr(q);
    if (!Object.keys(q).length) return a.setErr('Ghi lượng xuất thực tế');
    const form = e.currentTarget;
    void run(async () => {
      onChanged(await bff<Transfer>(`${base}/${t.id}/lines/${lineId}`, 'PATCH', { version: t.version, line: q }));
      form.reset(); // ô trống lại ⇒ ô còn chữ khi xuất = số chưa ghi
      return 'Đã ghi lượng xuất thực tế';
    });
  }

  function receive(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const lines: Record<string, unknown>[] = [];
    for (const l of t.lines) {
      const q = qtyFields(f, `g_${l.id}`, `u_${l.id}`, 'received');
      if (typeof q === 'string') return a.setErr(q);
      // TỪNG ô để trống ⇒ nhận đúng lượng đã xuất của chiều đó (máy chủ coi trường thiếu là 0 — hàng cân theo quả chỉ ghi
      // gam mà bỏ số quả sẽ thành mất hết số quả)
      q.received_g ??= l.shipped_g ?? 0;
      q.received_units ??= l.shipped_units ?? 0;
      const reason = String(f.get(`r_${l.id}`) ?? '').trim();
      lines.push({ line_id: l.id, ...q, ...(reason ? { variance_reason: reason } : {}) });
    }
    void run(async () => {
      onChanged(await post('/receive', { lines }));
      return `Đã ghi nhận nhận hàng phiếu ${t.code}`;
    });
  }

  return (
    <div className="card">
      <div className="row">
        <h2 className="grow">
          Phiếu điều chuyển <span className="mono">{t.code}</span> — {TRANSFER_STATUS_VI[t.status]}
          {t.overdue && <strong className="error-text"> — quá hạn</strong>}
        </h2>
        <button type="button" className="secondary" onClick={onClose}>
          Đóng
        </button>
      </div>
      <Alert text={a.err} />
      <Alert text={a.notice} kind="notice" />
      <p>
        Nơi xuất: <strong>{locLabel(t.from_location)}</strong> · Nơi nhận: <strong>{locLabel(t.to_location)}</strong>
        {t.note ? ` · Ghi chú: ${t.note}` : ''}
        {t.cancel_reason ? ` · Lý do hủy: ${t.cancel_reason}` : ''}
      </p>
      <p className="muted">
        Tạo lúc {dt(t.created_at)}
        {t.shipped_at ? ` · Xuất lúc ${dt(t.shipped_at)}` : ''}
        {t.received_at ? ` · Nhận lúc ${dt(t.received_at)}` : ''}
      </p>

      <form onSubmit={receive}>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Dòng</th>
                <th>Mặt hàng</th>
                <th>Lô (hạn dùng)</th>
                <th>Yêu cầu</th>
                <th>Xuất</th>
                <th>Nhận</th>
                <th>Lý do lệch</th>
                <th>
                  <span className="sr-only">Thao tác</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {t.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.line_no}</td>
                  <td>{l.sku.name}</td>
                  <td className="mono">
                    {l.batch.code} ({viDay(l.batch.expiry_date)})
                  </td>
                  <td>{qty(l.requested_g, l.requested_units)}</td>
                  <td>{qty(l.shipped_g, l.shipped_units)}</td>
                  <td>
                    {t.status === 'IN_TRANSIT' ? (
                      <div className="row">
                        {qtyDims(l.sku.sale_unit_type).g && (
                          <input
                            name={`g_${l.id}`}
                            inputMode="numeric"
                            aria-label={`Khối lượng nhận (gam) dòng ${l.line_no}`}
                            placeholder="gam"
                            size={8}
                          />
                        )}
                        {qtyDims(l.sku.sale_unit_type).u && (
                          <input
                            name={`u_${l.id}`}
                            inputMode="numeric"
                            aria-label={`Số đơn vị nhận dòng ${l.line_no}`}
                            placeholder="đơn vị"
                            size={6}
                          />
                        )}
                      </div>
                    ) : (
                      qty(l.received_g, l.received_units)
                    )}
                  </td>
                  <td>
                    {t.status === 'IN_TRANSIT' ? (
                      <input name={`r_${l.id}`} maxLength={500} aria-label={`Lý do lệch dòng ${l.line_no}`} />
                    ) : (
                      (l.variance_reason ?? '—')
                    )}
                  </td>
                  <td>
                    {t.status === 'DRAFT' && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={a.busy}
                        aria-label={`Xóa dòng ${l.line_no}`}
                        onClick={() =>
                          void run(async () => {
                            onChanged(
                              await bff<Transfer>(`${base}/${t.id}/lines/${l.id}?version=${t.version}`, 'DELETE'),
                            );
                            return `Đã xóa dòng ${l.line_no}`;
                          })
                        }
                      >
                        Xóa
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {!t.lines.length && (
                <tr>
                  <td colSpan={8} className="muted">
                    Chưa có mặt hàng nào
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {t.status === 'IN_TRANSIT' && (
          <>
            <p className="muted">
              Ô nhận để trống (gam hoặc số đơn vị) ⇒ nhận đúng lượng đã xuất của ô đó. Dòng lệch trên 10% cần lý do và
              ít nhất một ảnh chụp bằng ứng dụng nhân viên (của dòng đó hoặc cả phiếu).
            </p>
            <button type="submit" disabled={a.busy}>
              Ghi nhận nhận hàng
            </button>
          </>
        )}
      </form>

      {t.status === 'PICKING' && (
        <div className="mt12" ref={shipRef}>
          <h3>Lượng xuất thực tế</h3>
          <p className="muted">Không ghi ⇒ xuất đúng lượng yêu cầu.</p>
          {t.lines.map((l) => (
            <form key={l.id} className="row" data-line={l.id} onSubmit={(e) => saveShipped(e, l.id)}>
              <span className="grow">
                Dòng {l.line_no} — {l.sku.name} (lô <span className="mono">{l.batch.code}</span>)
              </span>
              {qtyDims(l.sku.sale_unit_type).g && (
                <input
                  name="g"
                  inputMode="numeric"
                  placeholder="gam"
                  aria-label={`Khối lượng xuất (gam) dòng ${l.line_no}`}
                />
              )}
              {qtyDims(l.sku.sale_unit_type).u && (
                <input
                  name="u"
                  inputMode="numeric"
                  placeholder="đơn vị"
                  aria-label={`Số đơn vị xuất dòng ${l.line_no}`}
                />
              )}
              <button type="submit" className="secondary" disabled={a.busy}>
                Ghi
              </button>
            </form>
          ))}
        </div>
      )}

      {t.photos && t.photos.length > 0 && (
        <div className="mt12">
          <h3>Ảnh lệch khi nhận</h3>
          <PhotoList photos={t.photos} base={`${base}/${t.id}/photos`} lineLabel={lineNo} />
        </div>
      )}

      {t.status === 'DRAFT' && (
        <form className="mt12" onSubmit={addLine}>
          <h3>Thêm mặt hàng</h3>
          <div className="row">
            <label className="grow">
              Tìm mặt hàng (mã hoặc tên)
              <input
                value={sq}
                onChange={(e) => setSq(e.target.value)}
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
              Mặt hàng
              <select value={sku} onChange={(e) => setSku(e.target.value)}>
                <option value="">— chọn —</option>
                {found.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.sku_code} — {s.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="grid">
            {qtyDims(found.find((x) => x.id === sku)?.sale_unit_type).g && (
              <label>
                Khối lượng cần chuyển (gam) — hàng cân
                <input name="g" inputMode="numeric" />
              </label>
            )}
            {qtyDims(found.find((x) => x.id === sku)?.sale_unit_type).u && (
              <label>
                Số đơn vị cần chuyển — hàng đếm / quả theo cân
                <input name="u" inputMode="numeric" />
              </label>
            )}
          </div>
          <div className="row">
            <button type="submit" disabled={a.busy}>
              Thêm mặt hàng
            </button>
          </div>
        </form>
      )}

      <div className="row mt12">
        {t.status === 'DRAFT' && (
          <>
            <button
              type="button"
              disabled={a.busy || !t.lines.length}
              onClick={() =>
                void run(async () => {
                  onChanged(await post('/start-picking'));
                  return 'Đã chuyển sang soạn hàng';
                })
              }
            >
              Bắt đầu soạn hàng
            </button>
            <button
              type="button"
              className="secondary"
              disabled={a.busy}
              onClick={() => {
                if (!window.confirm(`Xóa phiếu điều chuyển tạm ${t.code}?`)) return;
                void run(async () => {
                  await bff(`${base}/${t.id}`, 'DELETE');
                  onRemoved(t.id);
                });
              }}
            >
              Xóa phiếu tạm
            </button>
          </>
        )}
        {t.status === 'PICKING' && (
          <button
            type="button"
            disabled={a.busy}
            onClick={() => {
              const unsaved = t.lines.filter((l) =>
                [
                  ...(shipRef.current?.querySelectorAll<HTMLInputElement>(`form[data-line="${l.id}"] input`) ?? []),
                ].some((x) => x.value.trim() !== ''),
              );
              if (unsaved.length)
                return a.setErr(
                  `Dòng ${unsaved.map((l) => l.line_no).join(', ')}: lượng xuất đã gõ chưa ghi — bấm "Ghi" hoặc xóa ô rồi mới xuất hàng`,
                );
              if (!window.confirm(`Xuất hàng phiếu ${t.code}? Tồn ở nơi xuất sẽ bị trừ.`)) return;
              void run(async () => {
                onChanged(await post('/ship'));
                return `Đã xuất hàng phiếu ${t.code} — hàng đang trên đường tới nơi nhận`;
              });
            }}
          >
            Xuất hàng
          </button>
        )}
        {t.status === 'RECEIVED' && (
          <button
            type="button"
            disabled={a.busy}
            onClick={() =>
              void run(async () => {
                onChanged(await post('/close'));
                return `Đã đóng phiếu ${t.code}`;
              })
            }
          >
            Đóng phiếu
          </button>
        )}
        {t.status !== 'CLOSED' && t.status !== 'CANCELLED' && (
          <button type="button" className="secondary" onClick={() => setCancelOpen((v) => !v)}>
            {t.status === 'RECEIVED' ? 'Hủy phiếu đã nhận (chỉ Master Admin)…' : 'Hủy phiếu…'}
          </button>
        )}
      </div>
      {cancelOpen && (
        <form
          className="row mt12"
          onSubmit={(e) => {
            e.preventDefault();
            const reason = String(new FormData(e.currentTarget).get('reason') ?? '').trim();
            if (reason.length < 3) return a.setErr('Ghi lý do hủy (tối thiểu 3 ký tự)');
            void run(async () => {
              onChanged(await post('/cancel', { reason }));
              setCancelOpen(false);
              return `Đã hủy phiếu ${t.code}`;
            });
          }}
        >
          <label className="grow">
            Lý do hủy
            <input name="reason" maxLength={500} required />
          </label>
          <button type="submit" disabled={a.busy}>
            Xác nhận hủy
          </button>
        </form>
      )}
    </div>
  );
}
