'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert } from '../../../components/Alert';
import { LocationPicker } from '../../../components/LocationPicker';
import { PhotoList } from '../../../components/PhotoList';
import { bff } from '../../../lib/client/api';
import { dt } from '../../../lib/client/format';
import { DOC_STATUS_VI, grams, reloadOnConflict, vnd } from '../../../lib/client/purchasing';
import type { Batch, DocumentStatus, Supplier, SupplierReturn } from '../../../lib/client/types';
import { useAction } from '../../../lib/client/use-action';

const int = (v: FormDataEntryValue | null): number | undefined => {
  const s = String(v ?? '')
    .trim()
    .replace(/[.\s]/g, '');
  if (!s) return undefined;
  return /^\d+$/.test(s) ? Number(s) : NaN;
};

/**
 * CP05 lát 5 — trả hàng nhà cung cấp (§21.3.5): phiếu tạm ⇒ thêm lô + lượng trả (chi phí nhập hoàn lại tự gợi ý theo tỷ
 * lệ, sửa được nếu có quyền ghi giá) ⇒ hoàn thành (trừ tồn) ⇒ hủy (Master).
 */
export default function SupplierReturnsPage() {
  const [items, setItems] = useState<SupplierReturn[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [status, setStatus] = useState<DocumentStatus | ''>('');
  const applied = useRef<DocumentStatus | ''>('');
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [open, setOpen] = useState<SupplierReturn | null>(null);
  const [pickerRev, setPickerRev] = useState(0);
  const seq = useRef(0);
  const openSeq = useRef(0);
  const a = useAction();

  const load = useCallback(async (after?: string) => {
    const my = ++seq.current;
    const p = new URLSearchParams({ limit: '50' });
    if (applied.current) p.set('status', applied.current);
    if (after) p.set('after', after);
    const r = await bff<{ items: SupplierReturn[]; next_after: string | null }>(`/api/admin/supplier-returns?${p}`);
    if (my !== seq.current) return;
    setItems((cur) => (after ? [...cur, ...r.items] : r.items));
    setNext(r.next_after);
  }, []);
  useEffect(() => {
    void a.load(() => load());
    void a.load(async () => {
      setSuppliers((await bff<{ items: Supplier[] }>('/api/admin/suppliers?limit=500')).items);
    });
  }, [load, a.load]);

  const apply = useCallback((x: SupplierReturn) => {
    setOpen(x);
    setItems((cur) => (cur.some((y) => y.id === x.id) ? cur.map((y) => (y.id === x.id ? x : y)) : [x, ...cur]));
  }, []);

  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const form = e.currentTarget;
    const supplier = String(f.get('supplier_id') ?? '');
    const loc = String(f.get('location_id') ?? '');
    if (!supplier || !loc) return a.setErr('Chọn nhà cung cấp và vị trí trả hàng');
    const reason = String(f.get('reason') ?? '').trim();
    void a.run(async () => {
      const x = await bff<SupplierReturn>('/api/admin/supplier-returns', 'POST', {
        supplier_id: supplier,
        location_id: loc,
        ...(reason ? { reason } : {}),
      });
      form.reset();
      setPickerRev((v) => v + 1);
      apply(x);
      return `Đã tạo phiếu trả ${x.code} — thêm lô cần trả bên dưới`;
    });
  }

  return (
    <>
      <div className="card">
        <h1>Trả hàng nhà cung cấp</h1>
        <Alert text={a.err} />
        <Alert text={a.notice} kind="notice" />
        <form className="grid" onSubmit={create}>
          <label>
            Nhà cung cấp
            <select name="supplier_id" defaultValue="" required>
              <option value="">— chọn —</option>
              {suppliers
                .filter((s) => !s.archived_at)
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.code} — {s.name}
                  </option>
                ))}
            </select>
          </label>
          <LocationPicker key={pickerRev} name="location_id" />
          <label className="grow">
            Lý do trả
            <input name="reason" maxLength={500} />
          </label>
          <div className="row">
            <button type="submit" disabled={a.busy}>
              Tạo phiếu trả (phiếu tạm)
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>Danh sách phiếu trả</h2>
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
            <select value={status} onChange={(e) => setStatus(e.target.value as DocumentStatus | '')}>
              <option value="">Tất cả</option>
              {(Object.keys(DOC_STATUS_VI) as DocumentStatus[]).map((s) => (
                <option key={s} value={s}>
                  {DOC_STATUS_VI[s]}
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
                <th>Nhà cung cấp</th>
                <th>Vị trí</th>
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
                  <td>{DOC_STATUS_VI[x.status]}</td>
                  <td>{x.supplier.name}</td>
                  <td>{x.location.name}</td>
                  <td>{x.lines.length}</td>
                  <td>{dt(x.created_at)}</td>
                  <td>
                    <button
                      type="button"
                      className="secondary"
                      aria-label={`Mở phiếu trả ${x.code}`}
                      onClick={() =>
                        void a.load(async () => {
                          // chi tiết có ảnh hàng lỗi (danh sách không kèm) — chỉ lấy phiếu bấm sau cùng
                          const my = ++openSeq.current;
                          // lỗi của lần mở đã bị thay (bấm phiếu khác / đóng) ⇒ bỏ, không báo nhầm phiếu
                          const d = await bff<SupplierReturn>(`/api/admin/supplier-returns/${x.id}`).catch(
                            (err: unknown) => {
                              if (my === openSeq.current) throw err;
                              return null;
                            },
                          );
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
                    Chưa có phiếu trả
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
        <ReturnDetail
          key={open.id}
          r={open}
          onChanged={apply}
          onRemoved={(rid) => {
            setItems((cur) => cur.filter((y) => y.id !== rid));
            setOpen(null);
            a.setNotice('Đã xóa phiếu trả tạm');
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

function ReturnDetail({
  r,
  onChanged,
  onRemoved,
  onClose,
}: {
  r: SupplierReturn;
  onChanged: (x: SupplierReturn) => void;
  onRemoved: (id: string) => void;
  onClose: () => void;
}) {
  const [bq, setBq] = useState('');
  const [found, setFound] = useState<Batch[]>([]);
  const [batch, setBatch] = useState('');
  const [cancelOpen, setCancelOpen] = useState(false);
  // ảnh chỉ có ở chi tiết lúc mở; phản hồi các thao tác sửa không kèm ảnh ⇒ giữ ảnh của lần mở
  const [photos] = useState(r.photos ?? []);
  const a = useAction();
  const draft = r.status === 'DRAFT';
  /** thao tác ghi: người khác vừa sửa phiếu (409) ⇒ tải lại phiếu rồi báo */
  const run = (fn: () => Promise<unknown>) =>
    a.run(() =>
      reloadOnConflict(fn, async () => onChanged(await bff<SupplierReturn>(`/api/admin/supplier-returns/${r.id}`))),
    );

  async function search() {
    const q = bq.trim();
    if (!q) return;
    setBatch(''); // tìm lại ⇒ bỏ lô đã chọn (không thêm nhầm lô ẩn)
    const res = await bff<{ items: Batch[] }>(`/api/admin/batches?q=${encodeURIComponent(q)}&limit=50`);
    // chỉ lô của đúng nhà cung cấp trên phiếu
    setFound(res.items.filter((b) => b.supplier?.id === r.supplier.id));
  }

  function addLine(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const form = e.currentTarget;
    if (!batch) return a.setErr('Tìm và chọn lô cần trả');
    const g = int(f.get('qty_g'));
    const u = int(f.get('qty_units'));
    const refund = int(f.get('refund'));
    if ([g, u, refund].some((x) => Number.isNaN(x))) return a.setErr('Lượng trả / số tiền chỉ ghi số nguyên');
    void run(async () => {
      onChanged(
        await bff<SupplierReturn>(`/api/admin/supplier-returns/${r.id}/lines`, 'POST', {
          version: r.version,
          line: {
            batch_id: batch,
            ...(g !== undefined ? { qty_g: g } : {}),
            ...(u !== undefined ? { qty_units: u } : {}),
            ...(refund !== undefined ? { refund_landed_amount: refund } : {}),
          },
        }),
      );
      form.reset();
      setBatch('');
      return 'Đã thêm dòng — chi phí nhập hoàn lại đã gợi ý theo tỷ lệ trả';
    });
  }

  return (
    <div className="card">
      <div className="row">
        <h2 className="grow">
          Phiếu trả <span className="mono">{r.code}</span> — {DOC_STATUS_VI[r.status]}
        </h2>
        <button type="button" className="secondary" onClick={onClose}>
          Đóng
        </button>
      </div>
      <Alert text={a.err} />
      <Alert text={a.notice} kind="notice" />
      <p>
        Nhà cung cấp: <strong>{r.supplier.name}</strong> · Vị trí: <strong>{r.location.name}</strong>
        {r.reason ? ` · Lý do: ${r.reason}` : ''}
        {r.cancel_reason ? ` · Lý do hủy: ${r.cancel_reason}` : ''}
      </p>
      {photos.length > 0 && (
        <>
          <h3>Ảnh hàng lỗi</h3>
          <PhotoList photos={photos} base={`/api/admin/supplier-returns/${r.id}/photos`} />
        </>
      )}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Lô</th>
              <th>Mặt hàng</th>
              <th>Khối lượng trả</th>
              <th>Số đơn vị trả</th>
              {r.can_see_price && <th>Chi phí nhập hoàn lại</th>}
              <th>
                <span className="sr-only">Thao tác</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {r.lines.map((l) => (
              <tr key={l.id}>
                <td className="mono">{l.batch.code}</td>
                <td>{l.sku.name}</td>
                <td>{l.qty_g ? grams(l.qty_g) : '—'}</td>
                <td>{l.qty_units || '—'}</td>
                {r.can_see_price && <td>{vnd(l.refund_landed_amount)}</td>}
                <td>
                  {draft && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={a.busy}
                      aria-label={`Xóa dòng lô ${l.batch.code}`}
                      onClick={() =>
                        void run(async () => {
                          onChanged(
                            await bff<SupplierReturn>(
                              `/api/admin/supplier-returns/${r.id}/lines/${l.id}?version=${r.version}`,
                              'DELETE',
                            ),
                          );
                          return `Đã xóa dòng lô ${l.batch.code}`;
                        })
                      }
                    >
                      Xóa
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {!r.lines.length && (
              <tr>
                <td colSpan={6} className="muted">
                  Chưa có lô nào
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {draft && (
        <>
          <form className="mt12" onSubmit={addLine}>
            <h3>Thêm lô cần trả</h3>
            <div className="row">
              <label className="grow">
                Tìm mã lô
                <input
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
                    <option key={b.id} value={b.id}>
                      {b.code} — {b.sku.name} ({grams(b.qty_in_g)})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="grid">
              <label>
                Khối lượng trả (gam) — hàng cân
                <input name="qty_g" inputMode="numeric" />
              </label>
              <label>
                Số đơn vị trả — hàng đếm / quả theo cân
                <input name="qty_units" inputMode="numeric" />
              </label>
              {r.can_see_price && (
                <label>
                  Chi phí nhập hoàn lại (đồng) — trống = gợi ý theo tỷ lệ
                  <input name="refund" inputMode="numeric" />
                </label>
              )}
            </div>
            <div className="row">
              <button type="submit" disabled={a.busy}>
                Thêm dòng
              </button>
            </div>
          </form>
          <div className="row mt12">
            <button
              type="button"
              disabled={a.busy || !r.lines.length}
              onClick={() =>
                void run(async () => {
                  onChanged(
                    await bff<SupplierReturn>(`/api/admin/supplier-returns/${r.id}/complete`, 'POST', {
                      version: r.version,
                    }),
                  );
                  return `Đã hoàn thành phiếu trả ${r.code} — đã trừ tồn`;
                })
              }
            >
              Hoàn thành phiếu trả (trừ tồn)
            </button>
            <button
              type="button"
              className="secondary"
              disabled={a.busy}
              onClick={() => {
                if (!window.confirm(`Xóa phiếu trả tạm ${r.code}?`)) return;
                void run(async () => {
                  await bff(`/api/admin/supplier-returns/${r.id}`, 'DELETE');
                  onRemoved(r.id);
                  return `Đã xóa phiếu trả tạm ${r.code}`;
                });
              }}
            >
              Xóa phiếu tạm
            </button>
          </div>
        </>
      )}

      {r.status === 'COMPLETED' && (
        <>
          <div className="row mt12">
            <button type="button" className="secondary" onClick={() => setCancelOpen((v) => !v)}>
              Hủy phiếu trả (chỉ Master Admin)…
            </button>
          </div>
          {cancelOpen && (
            <form
              className="row mt12"
              onSubmit={(e) => {
                e.preventDefault();
                const reason = String(new FormData(e.currentTarget).get('reason') ?? '').trim();
                if (reason.length < 3) return a.setErr('Ghi lý do hủy (tối thiểu 3 ký tự)');
                void run(async () => {
                  onChanged(
                    await bff<SupplierReturn>(`/api/admin/supplier-returns/${r.id}/cancel`, 'POST', {
                      version: r.version,
                      reason,
                    }),
                  );
                  setCancelOpen(false);
                  return `Đã hủy phiếu trả ${r.code} — hàng quay lại tồn`;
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
        </>
      )}
    </div>
  );
}
