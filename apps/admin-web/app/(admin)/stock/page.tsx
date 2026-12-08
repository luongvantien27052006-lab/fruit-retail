'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert } from '../../../components/Alert';
import { LocationPicker } from '../../../components/LocationPicker';
import { bff } from '../../../lib/client/api';
import { locLabel, qty, type StockRow } from '../../../lib/client/inventory';
import { BATCH_STATUS_VI, viDay, vnd } from '../../../lib/client/purchasing';
import { LOCATION_VI, type BatchStatus, type LocationType } from '../../../lib/client/types';
import { useAction } from '../../../lib/client/use-action';

interface Filter {
  location: string;
  q: string;
  zero: boolean;
}

/**
 * CP06 lát 7 — tồn kho theo vị trí và lô: số lượng + giá trị tồn (giá trị chỉ hiện khi tài khoản được xem giá nhập; lô chờ
 * giá ⇒ "chờ giá"). Lọc theo vị trí (gồm cả vị trí đang vận chuyển), mã lô / mã hoặc tên mặt hàng; mặc định ẩn dòng hết hàng.
 */
export default function StockPage() {
  const [items, setItems] = useState<StockRow[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loc, setLoc] = useState('');
  const applied = useRef<Filter>({ location: '', q: '', zero: false });
  const seq = useRef(0);
  const a = useAction();

  const load = useCallback(async (after?: string) => {
    const my = ++seq.current;
    const f = applied.current;
    const p = new URLSearchParams({ limit: '100' });
    if (f.location) p.set('location_id', f.location);
    if (f.q) p.set('q', f.q);
    if (f.zero) p.set('include_zero', 'true');
    if (after) p.set('after', after);
    const r = await bff<{ items: StockRow[]; next_after: string | null }>(`/api/admin/stock?${p}`);
    if (my !== seq.current) return;
    setItems((cur) => (after ? [...cur, ...r.items] : r.items));
    setNext(r.next_after);
  }, []);
  useEffect(() => {
    void a.load(() => load());
  }, [load, a.load]);

  function filter(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    // chỉ chọn kho / cửa hàng mà chưa chọn vị trí ⇒ không lọc gì — báo thay vì hiện tồn toàn chuỗi
    if (f.get('location_id__owner') && !loc)
      return a.setErr('Chọn vị trí trong kho / cửa hàng đã chọn, hoặc để trống cả hai để xem mọi vị trí');
    applied.current = {
      location: loc,
      q: String(f.get('q') ?? '').trim(),
      zero: f.get('zero') === 'on',
    };
    void a.load(() => load());
  }

  const seeValue = items.some((x) => 'value' in x);
  const pageValue = items.reduce((s, x) => s + (x.value ?? 0), 0);

  return (
    <div className="card">
      <h1>Tồn kho</h1>
      <Alert text={a.err} />
      <form className="grid" onSubmit={filter} aria-label="Lọc tồn kho">
        <LocationPicker name="location_id" optional withTransit onChange={setLoc} />
        <label>
          Mã lô, mã hoặc tên mặt hàng
          <input name="q" maxLength={64} />
        </label>
        <label className="row">
          <input type="checkbox" name="zero" /> Hiện cả dòng đã hết hàng
        </label>
        <div className="row">
          <button type="submit">Lọc</button>
        </div>
      </form>
      <div className="table-wrap mt12">
        <table>
          <thead>
            <tr>
              <th>Vị trí</th>
              <th>Mặt hàng</th>
              <th>Lô</th>
              <th>Hạn dùng</th>
              <th>Trạng thái lô</th>
              <th>Tồn</th>
              {seeValue && <th>Giá trị tồn</th>}
            </tr>
          </thead>
          <tbody>
            {items.map((x) => (
              <tr key={`${x.location.id}.${x.batch.id}`}>
                <td>
                  {locLabel(x.location)}
                  {x.location.type === 'IN_TRANSIT' && (
                    <span className="muted"> ({LOCATION_VI[x.location.type as LocationType]})</span>
                  )}
                </td>
                <td>
                  <span className="mono">{x.sku.sku_code}</span> — {x.sku.name}
                </td>
                <td className="mono">{x.batch.code}</td>
                <td>{viDay(x.batch.expiry_date)}</td>
                <td>{BATCH_STATUS_VI[x.batch.status as BatchStatus] ?? x.batch.status}</td>
                <td>{x.blind_count ? 'Đang kiểm kê mù — ẩn số tồn' : qty(x.on_hand_g, x.on_hand_units)}</td>
                {seeValue && <td>{x.blind_count ? '—' : x.value === null ? 'Chờ giá' : vnd(x.value)}</td>}
              </tr>
            ))}
            {!items.length && (
              <tr>
                <td colSpan={7} className="muted">
                  Không có tồn kho phù hợp
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {seeValue && items.length > 0 && (
        <p className="muted">
          Tổng giá trị các dòng đang hiện: <strong>{vnd(pageValue)}</strong> (không gồm lô chờ giá)
        </p>
      )}
      {next && (
        <button type="button" className="secondary" disabled={a.busy} onClick={() => void a.run(() => load(next))}>
          Xem thêm
        </button>
      )}
    </div>
  );
}
