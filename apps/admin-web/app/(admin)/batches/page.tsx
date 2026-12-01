'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert } from '../../../components/Alert';
import { BatchLabelPrint } from '../../../components/BatchLabelPrint';
import { bff } from '../../../lib/client/api';
import { dt } from '../../../lib/client/format';
import { BATCH_STATUS_VI, grams, reloadOnConflict, viDay, vnd } from '../../../lib/client/purchasing';
import type { Batch, BatchStatus } from '../../../lib/client/types';
import { useAction } from '../../../lib/client/use-action';

/**
 * CP05 lát 5 — lô hàng: lọc "chờ giá" để Master nhập giá; sửa giá đã có cần lý do (lô đã bán / xuất ⇒ xác thực lại — hộp
 * xác thực tự hiện); chọn lô để in tem mã QR.
 */
export default function BatchesPage() {
  const [items, setItems] = useState<Batch[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [status, setStatus] = useState<BatchStatus | ''>('PENDING_COST');
  const [q, setQ] = useState('');
  const applied = useRef({ status: 'PENDING_COST' as BatchStatus | '', q: '' });
  const [pricing, setPricing] = useState<Batch | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const seq = useRef(0);
  const a = useAction();

  const load = useCallback(async (after?: string) => {
    const my = ++seq.current;
    const p = new URLSearchParams({ limit: '100' });
    if (applied.current.status) p.set('status', applied.current.status);
    if (applied.current.q) p.set('q', applied.current.q);
    if (after) p.set('after', after);
    const r = await bff<{ items: Batch[]; next_after: string | null }>(`/api/admin/batches?${p}`);
    if (my !== seq.current) return;
    setItems((cur) => (after ? [...cur, ...r.items] : r.items));
    setNext(r.next_after);
  }, []);
  useEffect(() => {
    void a.load(() => load());
  }, [load, a.load]);

  const seePrice = items.some((b) => 'invoice_amount' in b);

  function savePrice(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!pricing) return;
    const f = new FormData(e.currentTarget);
    const mode = String(f.get('mode') ?? 'kg');
    const raw = String(f.get('value') ?? '').replace(/[.\s]/g, '');
    if (!/^\d+$/.test(raw)) return a.setErr('Ghi giá là số nguyên (đồng)');
    const reason = String(f.get('reason') ?? '').trim();
    const correcting = pricing.invoice_amount != null;
    if (correcting && !reason) return a.setErr('Sửa giá nhập đã có cần ghi lý do');
    const b = pricing;
    void a.run(async () => {
      // lô vừa đổi (409) ⇒ tải lại danh sách, đóng ô nhập giá để mở lại với phiên bản mới
      const x = await reloadOnConflict(
        () =>
          bff<Batch>(`/api/admin/batches/${b.id}/cost`, 'POST', {
            version: b.version,
            ...(mode === 'kg' ? { price_per_kg: Number(raw) } : { invoice_amount: Number(raw) }),
            ...(reason ? { reason } : {}),
          }),
        async () => {
          setPricing(null);
          await load();
        },
      );
      setItems((cur) =>
        applied.current.status && x.status !== applied.current.status
          ? cur.filter((y) => y.id !== x.id)
          : cur.map((y) => (y.id === x.id ? x : y)),
      );
      setPricing(null);
      return `Đã ${correcting ? 'sửa' : 'nhập'} giá lô ${x.code}`;
    });
  }

  return (
    <>
      <div className="card">
        <h1>Lô hàng</h1>
        <Alert text={a.err} />
        <Alert text={a.notice} kind="notice" />
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            applied.current = { status, q: q.trim() };
            setPicked([]);
            void a.load(() => load());
          }}
        >
          <label>
            Trạng thái
            <select value={status} onChange={(e) => setStatus(e.target.value as BatchStatus | '')}>
              <option value="">Tất cả</option>
              {(Object.keys(BATCH_STATUS_VI) as BatchStatus[]).map((s) => (
                <option key={s} value={s}>
                  {BATCH_STATUS_VI[s]}
                </option>
              ))}
            </select>
          </label>
          <label className="grow">
            Mã lô
            <input value={q} onChange={(e) => setQ(e.target.value)} maxLength={32} />
          </label>
          <button type="submit">Lọc</button>
        </form>
        <div className="table-wrap mt12">
          <table>
            <thead>
              <tr>
                <th>
                  <span className="sr-only">Chọn để in tem</span>
                </th>
                <th>Mã lô</th>
                <th>Trạng thái</th>
                <th>Mặt hàng</th>
                <th>Nhà cung cấp</th>
                <th>Phiếu nhận</th>
                <th>Ngày nhận</th>
                <th>Hạn dùng</th>
                <th>Lượng nhập</th>
                {seePrice && <th>Tiền hàng</th>}
                {seePrice && <th>Chi phí nhập</th>}
                <th>
                  <span className="sr-only">Thao tác</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((b) => (
                <tr key={b.id}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Chọn lô ${b.code} để in tem`}
                      checked={picked.includes(b.id)}
                      onChange={(e) =>
                        setPicked((cur) => (e.target.checked ? [...cur, b.id] : cur.filter((x) => x !== b.id)))
                      }
                    />
                  </td>
                  <td className="mono">{b.code}</td>
                  <td>{BATCH_STATUS_VI[b.status]}</td>
                  <td>{b.sku.name}</td>
                  <td>{b.supplier?.name ?? '—'}</td>
                  <td className="mono">{b.receipt?.code ?? '—'}</td>
                  <td>{dt(b.received_at)}</td>
                  <td>{viDay(b.expiry_date)}</td>
                  <td>
                    {grams(b.qty_in_g)}
                    {b.qty_in_units ? ` / ${b.qty_in_units} đơn vị` : ''}
                  </td>
                  {seePrice && <td>{b.invoice_amount == null ? 'Chưa có giá' : vnd(b.invoice_amount)}</td>}
                  {seePrice && <td>{vnd(b.landed_extra_amount)}</td>}
                  <td>
                    {seePrice && (b.status === 'PENDING_COST' || b.status === 'ACTIVE' || b.status === 'DEPLETED') && (
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`${b.invoice_amount == null ? 'Nhập giá' : 'Sửa giá'} lô ${b.code}`}
                        onClick={() => setPricing(b)}
                      >
                        {b.invoice_amount == null ? 'Nhập giá' : 'Sửa giá'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {!items.length && (
                <tr>
                  <td colSpan={12} className="muted">
                    Không có lô nào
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

      {pricing && (
        <div className="card">
          <h2>
            {pricing.invoice_amount == null ? 'Nhập giá' : 'Sửa giá'} lô <span className="mono">{pricing.code}</span> —{' '}
            {pricing.sku.name}
          </h2>
          <p className="muted">
            Lượng nhập {grams(pricing.qty_in_g)}. Giá vốn của lô = tiền hàng + chi phí nhập đã phân bổ (
            {vnd(pricing.landed_extra_amount)}).
            {pricing.invoice_amount != null &&
              ' Lô đã bán / xuất thì chỉ Master Admin sửa được và phải xác thực lại; báo cáo đã phát hành không tự đổi.'}
          </p>
          <form key={pricing.id} className="grid" onSubmit={savePrice}>
            <label>
              Ghi theo
              <select name="mode" defaultValue={pricing.qty_in_g > 0 ? 'kg' : 'amount'}>
                {pricing.qty_in_g > 0 && (
                  <option value="kg">Giá đồng / kg (máy tính tiền hàng theo khối lượng nhận)</option>
                )}
                <option value="amount">Tổng tiền hàng của lô (đồng)</option>
              </select>
            </label>
            <label>
              Giá trị (đồng)
              <input name="value" inputMode="numeric" required />
            </label>
            <label className="grow">
              Lý do {pricing.invoice_amount != null ? '(bắt buộc khi sửa)' : '(không bắt buộc)'}
              <input name="reason" maxLength={500} />
            </label>
            <div className="row">
              <button type="submit" disabled={a.busy}>
                Lưu giá
              </button>
              <button type="button" className="secondary" onClick={() => setPricing(null)}>
                Thôi
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="card">
        <h2>In tem lô</h2>
        <p className="muted">Đánh dấu các lô ở bảng trên rồi tạo trang tem (mã QR chứa mã lô — dán lên thùng).</p>
        <BatchLabelPrint batchIds={picked} frameName="batch-labels-page" />
      </div>
    </>
  );
}
