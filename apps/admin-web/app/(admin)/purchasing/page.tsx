'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert } from '../../../components/Alert';
import { LocationPicker } from '../../../components/LocationPicker';
import { bff } from '../../../lib/client/api';
import { dt } from '../../../lib/client/format';
import { DOC_STATUS_VI } from '../../../lib/client/purchasing';
import type { DocumentStatus, Receipt, ReceiptListItem, Supplier } from '../../../lib/client/types';
import { useAction } from '../../../lib/client/use-action';
import { ReceiptDetail } from './ReceiptDetail';

/** CP05 lát 5 — nhận hàng nhà cung cấp: danh sách phiếu (lọc trạng thái, thời gian), tạo phiếu, mở phiếu để nhập dòng. */
export default function PurchasingPage() {
  const [items, setItems] = useState<ReceiptListItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [status, setStatus] = useState<DocumentStatus | ''>('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [q, setQ] = useState('');
  const applied = useRef({ status: '' as DocumentStatus | '', from: '', to: '', q: '' });
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  /** đổi ⇒ dựng lại ô chọn vị trí (form.reset không xóa được trạng thái của ô có điều khiển) */
  const [pickerRev, setPickerRev] = useState(0);
  /** số thứ tự lượt tải — kết quả về muộn của lượt cũ bị bỏ (lọc rồi bấm "Xem thêm" nhanh) */
  const seq = useRef(0);
  const a = useAction();

  const load = useCallback(async (after?: string) => {
    const my = ++seq.current;
    const f = applied.current;
    const p = new URLSearchParams({ limit: '50' });
    if (f.status) p.set('status', f.status);
    // ngày theo giờ Việt Nam: từ 00:00 ngày đầu tới 00:00 ngày sau ngày cuối
    if (f.from) p.set('from', `${f.from}T00:00:00+07:00`);
    if (f.to) p.set('to', new Date(new Date(`${f.to}T00:00:00+07:00`).getTime() + 86_400_000).toISOString());
    if (f.q) p.set('q', f.q);
    if (after) p.set('after', after);
    const r = await bff<{ items: ReceiptListItem[]; next_after: string | null }>(`/api/admin/receipts?${p}`);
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

  /** phiếu đổi (lưu dòng / hoàn thành / hủy) ⇒ cập nhật dòng danh sách tương ứng */
  const changed = useCallback(
    (r: Receipt | null, removedId?: string) => {
      if (removedId) {
        setItems((cur) => cur.filter((x) => x.id !== removedId));
        setOpenId(null);
        a.setNotice('Đã xóa phiếu tạm');
        return;
      }
      if (!r) return;
      setItems((cur) =>
        cur.map((x) =>
          x.id === r.id
            ? {
                ...x,
                status: r.status,
                line_count: r.lines.length,
                completed_at: r.completed_at,
                cancelled_at: r.cancelled_at,
              }
            : x,
        ),
      );
    },
    [a.setNotice],
  );

  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const form = e.currentTarget;
    const body: Record<string, unknown> = {
      supplier_id: String(f.get('supplier_id') ?? ''),
      location_id: String(f.get('location_id') ?? ''),
    };
    const inv = String(f.get('invoice_ref') ?? '').trim();
    if (inv) body['invoice_ref'] = inv;
    const note = String(f.get('note') ?? '').trim();
    if (note) body['note'] = note;
    if (!body['supplier_id'] || !body['location_id']) return a.setErr('Chọn nhà cung cấp và vị trí nhận');
    void a.run(async () => {
      const r = await bff<Receipt>('/api/admin/receipts', 'POST', body);
      form.reset();
      setPickerRev((v) => v + 1);
      applied.current = { status: '', from: '', to: '', q: '' };
      setStatus('');
      setFrom('');
      setTo('');
      setQ('');
      await load();
      setOpenId(r.id);
      return `Đã tạo phiếu ${r.code} — thêm dòng hàng bên dưới`;
    });
  }

  return (
    <>
      <div className="card">
        <h1>Nhập hàng từ nhà cung cấp</h1>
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
          <label>
            Số hóa đơn / phiếu giao của nhà cung cấp
            <input name="invoice_ref" maxLength={64} />
          </label>
          <label>
            Ghi chú
            <input name="note" maxLength={2000} />
          </label>
          <div className="row">
            <button type="submit" disabled={a.busy}>
              Tạo phiếu nhận (phiếu tạm)
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>Danh sách phiếu nhận</h2>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            applied.current = { status, from, to, q: q.trim() };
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
          <label>
            Nhận từ ngày
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            Đến ngày
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <label className="grow">
            Mã phiếu / số hóa đơn
            <input value={q} onChange={(e) => setQ(e.target.value)} maxLength={64} />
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
                <th>Vị trí nhận</th>
                <th>Thời điểm nhận</th>
                <th>Số dòng</th>
                <th>Người tạo</th>
                <th>
                  <span className="sr-only">Thao tác</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.id} className={r.status === 'CANCELLED' ? 'archived' : undefined}>
                  <td className="mono">{r.code}</td>
                  <td>{DOC_STATUS_VI[r.status]}</td>
                  <td>{r.supplier.name}</td>
                  <td>{r.location.name}</td>
                  <td>{dt(r.received_at)}</td>
                  <td>{r.line_count}</td>
                  <td>{r.created_by.name ?? ''}</td>
                  <td>
                    <button
                      type="button"
                      className="secondary"
                      aria-label={`Mở phiếu ${r.code}`}
                      onClick={() => setOpenId(r.id)}
                    >
                      Mở
                    </button>
                  </td>
                </tr>
              ))}
              {!items.length && (
                <tr>
                  <td colSpan={8} className="muted">
                    Chưa có phiếu nhận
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

      {openId && <ReceiptDetail key={openId} id={openId} onChanged={changed} onClose={() => setOpenId(null)} />}
    </>
  );
}
