'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert } from '../../../components/Alert';
import { BatchLabelPrint } from '../../../components/BatchLabelPrint';
import { PhotoList } from '../../../components/PhotoList';
import { bff } from '../../../lib/client/api';
import { dt } from '../../../lib/client/format';
import {
  BATCH_STATUS_VI,
  DOC_STATUS_VI,
  METHOD_VI,
  PAYER_VI,
  QC_VI,
  grams,
  intField,
  newId,
  reloadOnConflict,
  viDay,
  vnd,
} from '../../../lib/client/purchasing';
import type {
  AllocationMethod,
  ContainerType,
  LandedCostType,
  QcResult,
  Receipt,
  ReceiptLine,
  Sku,
} from '../../../lib/client/types';
import { useAction } from '../../../lib/client/use-action';

/** tiền: cho phép dấu chấm phân tách hàng nghìn */
const num = (v: FormDataEntryValue | null) => intField(v, true);

/** Một phiếu nhận: dòng hàng (cân, đếm, kiểm hàng, giá), chi phí nhập, hoàn thành / hủy, in tem lô (§5.3, §5.4). */
export function ReceiptDetail({
  id,
  onChanged,
  onClose,
}: {
  id: string;
  onChanged: (r: Receipt | null, removedId?: string) => void;
  onClose: () => void;
}) {
  const [r, setR] = useState<Receipt | null>(null);
  // ảnh chỉ có ở chi tiết / khi gắn ảnh; phản hồi các thao tác sửa không kèm ảnh ⇒ giữ riêng
  const [photos, setPhotos] = useState<NonNullable<Receipt['photos']>>([]);
  const [containers, setContainers] = useState<ContainerType[]>([]);
  /** null = chưa biết / không có quyền ghi giá nhập (không thêm chi phí được) */
  const [costTypes, setCostTypes] = useState<LandedCostType[] | null>(null);
  const [editing, setEditing] = useState<ReceiptLine | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  /** đổi sau mỗi lần thêm dòng ⇒ form thêm dòng trống lại (không giữ cân / giá của dòng trước) */
  const [formRev, setFormRev] = useState(0);
  const a = useAction();

  const load = useCallback(async () => {
    const x = await bff<Receipt>(`/api/admin/receipts/${id}`);
    setR(x);
    setPhotos(x.photos ?? []);
  }, [id]);
  useEffect(() => {
    void a.load(load);
    bff<{ items: ContainerType[] }>('/api/admin/container-types')
      .then((x) => setContainers(x.items))
      .catch(() => setContainers([]));
    bff<{ items: LandedCostType[] }>('/api/admin/landed-cost-types')
      .then((x) => setCostTypes(x.items))
      .catch(() => setCostTypes(null));
  }, [load, a.load]);

  const apply = useCallback(
    (x: Receipt) => {
      setR(x);
      // phản hồi không kèm ảnh (vd xóa dòng): bỏ ảnh của dòng không còn trên phiếu (máy chủ đã gỡ theo dòng)
      if (x.photos) setPhotos(x.photos);
      else setPhotos((ps) => ps.filter((p) => !p.line_id || x.lines.some((l) => l.id === p.line_id)));
      onChanged(x);
    },
    [onChanged],
  );
  /** mọi thao tác ghi: người khác vừa sửa phiếu (409) ⇒ tải lại phiếu rồi báo */
  const run = useCallback(
    (fn: () => Promise<unknown>) =>
      a.run(() =>
        reloadOnConflict(fn, async () => {
          // tải lại phiếu mới nhất: cập nhật cả danh sách, bỏ dòng đang sửa (so sánh trên bản cũ sẽ gửi thiếu)
          apply(await bff<Receipt>(`/api/admin/receipts/${id}`));
          setEditing(null);
          setFormRev((v) => v + 1);
        }),
      ),
    [a.run, apply, id],
  );

  if (!r)
    return (
      <div className="card">
        <Alert text={a.err} />
        <p className="muted">Đang tải phiếu…</p>
      </div>
    );
  const draft = r.status === 'DRAFT';
  const batchIds = r.lines.flatMap((l) => (l.batch ? [l.batch.id] : []));
  const manualCosts = r.costs.filter((c) => c.method === 'MANUAL' && !c.allocated_at);

  function complete(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!r) return;
    const f = new FormData(e.currentTarget);
    const manual = manualCosts.map((c) => ({
      entry_id: c.id,
      shares: r.lines
        .filter((l) => l.qc_result !== 'FAIL')
        .map((l) => ({ line_id: l.id, amount: num(f.get(`m-${c.id}-${l.id}`)) ?? 0 })),
    }));
    if (manual.some((m) => m.shares.some((s) => Number.isNaN(s.amount))))
      return a.setErr('Số tiền chỉ định tay phải là số nguyên');
    void run(async () => {
      const x = await bff<Receipt>(`/api/admin/receipts/${r.id}/complete`, 'POST', {
        version: r.version,
        ...(manual.length ? { manual_allocations: manual } : {}),
      });
      apply(x);
      return `Đã hoàn thành phiếu ${x.code}: tạo ${x.lines.filter((l) => l.batch).length} lô, ghi nhập kho`;
    });
  }

  return (
    <div className="card">
      <div className="row">
        <h2 className="grow">
          Phiếu <span className="mono">{r.code}</span> — {DOC_STATUS_VI[r.status]}
        </h2>
        <button type="button" className="secondary" onClick={onClose}>
          Đóng
        </button>
      </div>
      <Alert text={a.err} />
      <Alert text={a.notice} kind="notice" />
      <p>
        Nhà cung cấp: <strong>{r.supplier.name}</strong> · Vị trí nhận: <strong>{r.location.name}</strong> · Thời điểm
        nhận: {dt(r.received_at)}
        {r.invoice_ref ? ` · Hóa đơn: ${r.invoice_ref}` : ''} · Người tạo: {r.created_by.name ?? ''}
        {r.cancel_reason ? ` · Lý do hủy: ${r.cancel_reason}` : ''}
      </p>
      {photos.length > 0 && (
        <>
          <h3>Ảnh nhận hàng (chụp trên máy tính bảng)</h3>
          <PhotoList
            photos={photos}
            base={`/api/admin/receipts/${r.id}/photos`}
            lineLabel={(lid) => String(r.lines.find((l) => l.id === lid)?.line_no ?? '?')}
          />
        </>
      )}
      {!r.can_see_price && (
        <p className="muted">
          Bạn không có quyền xem giá nhập — dòng không ghi giá sẽ tạo lô "chờ giá", Master Admin nhập giá sau.
        </p>
      )}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Dòng</th>
              <th>Mặt hàng</th>
              <th>Số thùng × bì mỗi thùng</th>
              <th>Cân cả bì</th>
              <th>Khối lượng tịnh</th>
              <th>Số đếm</th>
              <th>Kiểm hàng</th>
              <th>Nhận</th>
              {r.can_see_price && <th>Giá nhập</th>}
              {r.can_see_price && <th>Tiền hàng</th>}
              <th>Hạn dùng</th>
              <th>Lô</th>
              <th>
                <span className="sr-only">Thao tác</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {r.lines.map((l) => (
              <tr key={l.id}>
                <td>{l.line_no}</td>
                <td>
                  {l.sku.name} <span className="mono muted">{l.sku.sku_code}</span>
                </td>
                <td>
                  {l.containers} × {grams(l.container_tare_g)}
                  {l.container_type ? ` (${l.container_type.name})` : ''}
                </td>
                <td>{grams(l.gross_g)}</td>
                <td>{grams(l.net_g)}</td>
                <td>{l.units ?? '—'}</td>
                <td>
                  {QC_VI[l.qc_result]}
                  {l.rejected_g || l.rejected_units
                    ? ` — loại ${l.rejected_g ? grams(l.rejected_g) : ''}${l.rejected_units ? ` ${l.rejected_units} đơn vị` : ''}`
                    : ''}
                </td>
                <td>
                  {grams(l.accepted_g)}
                  {l.accepted_units ? ` / ${l.accepted_units} đơn vị` : ''}
                </td>
                {r.can_see_price && (
                  <td>
                    {l.invoice_price_per_kg != null
                      ? `${vnd(l.invoice_price_per_kg)}/kg`
                      : l.invoice_price_per_unit != null
                        ? `${vnd(l.invoice_price_per_unit)}/${l.sku_unit?.name ?? 'đơn vị mua'}`
                        : 'Chưa có giá'}
                  </td>
                )}
                {r.can_see_price && <td>{vnd(l.invoice_amount)}</td>}
                <td>{viDay(l.expiry_date)}</td>
                <td>
                  {l.batch ? (
                    <>
                      <span className="mono">{l.batch.code}</span> ({BATCH_STATUS_VI[l.batch.status]})
                    </>
                  ) : (
                    '—'
                  )}
                </td>
                <td>
                  {draft && (
                    <div className="row">
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`Sửa dòng ${l.line_no}`}
                        onClick={() => setEditing(l)}
                      >
                        Sửa
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={a.busy}
                        aria-label={`Xóa dòng ${l.line_no}`}
                        onClick={() =>
                          void run(async () => {
                            apply(
                              await bff<Receipt>(
                                `/api/admin/receipts/${r.id}/lines/${l.id}?version=${r.version}`,
                                'DELETE',
                              ),
                            );
                            if (editing?.id === l.id) setEditing(null);
                            return `Đã xóa dòng ${l.line_no}`;
                          })
                        }
                      >
                        Xóa
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
            {!r.lines.length && (
              <tr>
                <td colSpan={13} className="muted">
                  Chưa có dòng hàng
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {draft && (
        <LineForm
          key={editing?.id ?? `new-${formRev}`}
          receipt={r}
          line={editing}
          containers={containers}
          busy={a.busy}
          run={run}
          setErr={a.setErr}
          onSaved={(x) => {
            apply(x);
            setEditing(null);
            setFormRev((v) => v + 1);
          }}
          onCancelEdit={() => setEditing(null)}
        />
      )}

      {r.can_see_price && (
        <Costs receipt={r} types={costTypes} busy={a.busy} run={run} setErr={a.setErr} onSaved={apply} />
      )}

      {draft && (
        <form className="mt12" onSubmit={complete}>
          {manualCosts.length > 0 && (
            <fieldset>
              <legend>Chi phí chỉ định tay — ghi số tiền cho từng dòng (tổng phải đúng số tiền khoản)</legend>
              {manualCosts.map((c) => (
                <div key={c.id} className="grid">
                  <strong>
                    {c.type_name}: {vnd(c.amount)}
                  </strong>
                  {r.lines
                    .filter((l) => l.qc_result !== 'FAIL')
                    .map((l) => (
                      <label key={l.id}>
                        Dòng {l.line_no} — {l.sku.name}
                        <input name={`m-${c.id}-${l.id}`} inputMode="numeric" defaultValue="0" />
                      </label>
                    ))}
                </div>
              ))}
            </fieldset>
          )}
          <div className="row">
            <button type="submit" disabled={a.busy || !r.lines.length}>
              Hoàn thành phiếu (tạo lô, ghi nhập kho)
            </button>
            <button
              type="button"
              className="secondary"
              disabled={a.busy}
              onClick={() => {
                if (!window.confirm(`Xóa phiếu tạm ${r.code}?`)) return;
                void run(async () => {
                  await bff(`/api/admin/receipts/${r.id}`, 'DELETE');
                  onChanged(null, r.id);
                  return `Đã xóa phiếu tạm ${r.code}`;
                });
              }}
            >
              Xóa phiếu tạm
            </button>
          </div>
        </form>
      )}

      {r.status === 'COMPLETED' && (
        <>
          <div className="row mt12">
            <button type="button" className="secondary" onClick={() => setCancelOpen((v) => !v)}>
              Hủy phiếu (chỉ Master Admin)…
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
                  apply(
                    await bff<Receipt>(`/api/admin/receipts/${r.id}/cancel`, 'POST', { version: r.version, reason }),
                  );
                  setCancelOpen(false);
                  return `Đã hủy phiếu ${r.code} — ghi bút toán đảo, tồn của các lô về 0`;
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
          {batchIds.length > 0 && <BatchLabelPrint batchIds={batchIds} frameName={`batch-labels-${r.id}`} />}
        </>
      )}
    </div>
  );
}

/** Thêm / sửa một dòng nhận. Sửa: chỉ gửi trường đổi. Giá chỉ gửi khi có ghi (người không có quyền ghi giá để trống). */
function LineForm({
  receipt,
  line,
  containers,
  busy,
  run,
  setErr,
  onSaved,
  onCancelEdit,
}: {
  receipt: Receipt;
  line: ReceiptLine | null;
  containers: ContainerType[];
  busy: boolean;
  run: (fn: () => Promise<unknown>) => Promise<boolean>;
  setErr: (s: string) => void;
  onSaved: (r: Receipt) => void;
  onCancelEdit: () => void;
}) {
  const [skuQ, setSkuQ] = useState('');
  const [found, setFound] = useState<Sku[]>([]);
  const [sku, setSku] = useState<Sku | null>(null);
  const [qc, setQc] = useState<QcResult>(line?.qc_result ?? 'PASS');
  const [priceMode, setPriceMode] = useState<'none' | 'kg' | 'unit'>(
    line?.invoice_price_per_kg != null ? 'kg' : line?.invoice_price_per_unit != null ? 'unit' : 'none',
  );

  // sửa dòng: tải mặt hàng để có danh sách đơn vị mua (ô chọn đơn vị phải hiện cả khi sửa — review react lát 5)
  useEffect(() => {
    if (!line) return;
    let live = true;
    bff<Sku>(`/api/admin/skus/${line.sku.id}`)
      .then((x) => live && setSku(x))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [line]);

  async function search() {
    const q = skuQ.trim();
    if (!q) return;
    setFound((await bff<{ items: Sku[] }>(`/api/admin/skus?q=${encodeURIComponent(q)}&limit=20`)).items);
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const out: Record<string, unknown> = {};
    if (!line) {
      if (!sku) return setErr('Tìm và chọn mặt hàng');
      out['sku_id'] = sku.id;
    }
    const ints: [string, string][] = [
      ['containers', 'containers'],
      ['gross_g', 'gross_g'],
      ['units', 'units'],
      ['avg_piece_g', 'avg_piece_g'],
      ['rejected_g', 'rejected_g'],
      ['rejected_units', 'rejected_units'],
    ];
    for (const [field, key] of ints) {
      const v = intField(f.get(field));
      if (Number.isNaN(v)) return setErr('Các ô số lượng / khối lượng chỉ ghi số nguyên');
      if (v !== undefined) out[key] = v;
      else if (line && (key === 'units' || key === 'avg_piece_g')) out[key] = null;
    }
    // loại thùng + bì: thêm mới gửi đủ; sửa chỉ gửi phần đổi — đổi loại thùng mà không sửa bì ⇒ bỏ bì để máy chủ lấy bì
    // chuẩn của loại mới; xóa trống ô bì ⇒ gửi lại loại thùng để máy chủ đặt bì chuẩn (review react lát 5)
    const ct = String(f.get('container_type_id') ?? '') || null;
    const tare = intField(f.get('container_tare_g'));
    if (Number.isNaN(tare)) return setErr('Bì chỉ ghi số nguyên (gam)');
    if (!line) {
      out['container_type_id'] = ct;
      if (tare !== undefined) out['container_tare_g'] = tare;
    } else {
      const ctChanged = ct !== (line.container_type?.id ?? null);
      const tareChanged = tare !== undefined && tare !== line.container_tare_g;
      if (ctChanged || tare === undefined) out['container_type_id'] = ct;
      if (tareChanged) out['container_tare_g'] = tare;
    }
    // đơn vị mua: chỉ khi ô có trên form; sửa chỉ gửi khi đổi (tránh xóa đơn vị của dòng giá theo đơn vị)
    if (f.has('sku_unit_id')) {
      const unit = String(f.get('sku_unit_id') ?? '') || null;
      if (!line || unit !== (line.sku_unit?.id ?? null)) out['sku_unit_id'] = unit;
    }
    out['qc_result'] = qc;
    if (qc === 'PASS') {
      out['rejected_g'] = 0;
      out['rejected_units'] = 0;
    }
    const reason = String(f.get('reject_reason') ?? '').trim();
    out['reject_reason'] = reason || null;
    const ripe = String(f.get('ripeness_stage') ?? '');
    out['ripeness_stage'] = ripe ? Number(ripe) : null;
    const brix = String(f.get('brix') ?? '').trim();
    if (brix) {
      const xs = brix.split(/[\s;]+/).map((x) => Math.round(Number(x.replace(',', '.')) * 10));
      if (xs.some((x) => !Number.isFinite(x) || x < 0 || x > 400) || xs.length > 3)
        return setErr('Độ ngọt: 1–3 số, mỗi số 0–40 (ví dụ 16,5 17)');
      out['brix_x10'] = xs;
    } else out['brix_x10'] = [];
    const exp = String(f.get('expiry_date') ?? '');
    out['expiry_date'] = exp || null;
    const price = num(f.get('price'));
    if (Number.isNaN(price)) return setErr('Giá nhập chỉ ghi số nguyên (đồng)');
    if (priceMode !== 'none' && price === undefined) return setErr('Ghi giá nhập, hoặc chọn kiểu giá "Chưa có giá"');
    const samePrice =
      !!line &&
      ((priceMode === 'kg' && line.invoice_price_per_kg === price) ||
        (priceMode === 'unit' && line.invoice_price_per_unit === price));
    // giá không đổi thì không gửi (người chỉ có quyền xem giá vẫn sửa được trường khác)
    if (priceMode !== 'none' && price !== undefined && !samePrice)
      out[priceMode === 'kg' ? 'invoice_price_per_kg' : 'invoice_price_per_unit'] = price;
    else if (line && priceMode === 'none' && line.has_price && receipt.can_see_price) {
      out['invoice_price_per_kg'] = null;
      out['invoice_price_per_unit'] = null;
    }
    void run(async () => {
      const x = line
        ? await bff<Receipt>(`/api/admin/receipts/${receipt.id}/lines/${line.id}`, 'PATCH', {
            version: receipt.version,
            line: out,
          })
        : await bff<Receipt>(`/api/admin/receipts/${receipt.id}/lines`, 'POST', {
            version: receipt.version,
            line: out,
          });
      onSaved(x);
      return line ? `Đã sửa dòng ${line.line_no}` : 'Đã thêm dòng';
    });
  }

  const units = sku?.units.filter((u) => u.id === line?.sku_unit?.id || (u.for_purchase && !u.archived_at)) ?? [];
  return (
    <form className="mt12" onSubmit={submit}>
      <h3>{line ? `Sửa dòng ${line.line_no} — ${line.sku.name}` : 'Thêm dòng hàng'}</h3>
      {!line && (
        <div className="row">
          <label className="grow">
            Tìm mặt hàng (mã / tên)
            <input
              value={skuQ}
              onChange={(e) => setSkuQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void search();
                }
              }}
            />
          </label>
          <button type="button" className="secondary" onClick={() => void search()}>
            Tìm
          </button>
          <label className="grow">
            Mặt hàng
            <select value={sku?.id ?? ''} onChange={(e) => setSku(found.find((x) => x.id === e.target.value) ?? null)}>
              <option value="">— chọn —</option>
              {found
                .filter((x) => !x.archived_at && x.stock_base !== 'NONE')
                .map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.sku_code} — {x.name}
                  </option>
                ))}
            </select>
          </label>
        </div>
      )}
      <div className="grid">
        <label>
          Loại thùng / sọt
          <select name="container_type_id" defaultValue={line?.container_type?.id ?? ''}>
            <option value="">(không dùng thùng chuẩn)</option>
            {containers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} — bì {grams(c.tare_g)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Số thùng
          <input name="containers" inputMode="numeric" defaultValue={line?.containers ?? 0} />
        </label>
        <label>
          Bì mỗi thùng (gam) — trống = bì chuẩn của loại thùng
          <input name="container_tare_g" inputMode="numeric" defaultValue={line ? line.container_tare_g : ''} />
        </label>
        <label>
          Cân cả bì (gam)
          <input name="gross_g" inputMode="numeric" defaultValue={line?.gross_g ?? ''} />
        </label>
        <label>
          Số quả / cái đếm được
          <input name="units" inputMode="numeric" defaultValue={line?.units ?? ''} />
        </label>
        <label>
          Trọng lượng trung bình một quả (gam)
          <input name="avg_piece_g" inputMode="numeric" defaultValue={line?.avg_piece_g ?? ''} />
        </label>
        <label>
          Độ ngọt (1–3 mẫu, ví dụ 16,5 17)
          <input
            name="brix"
            defaultValue={line?.brix_x10.map((x) => String(x / 10).replace('.', ',')).join(' ') ?? ''}
          />
        </label>
        <label>
          Độ chín
          <select name="ripeness_stage" defaultValue={line?.ripeness_stage ?? ''}>
            <option value="">(không theo dõi)</option>
            {[1, 2, 3, 4, 5].map((x) => (
              <option key={x} value={x}>
                Mức {x}
              </option>
            ))}
          </select>
        </label>
        <label>
          Kết quả kiểm hàng
          <select value={qc} onChange={(e) => setQc(e.target.value as QcResult)}>
            {(Object.keys(QC_VI) as QcResult[]).map((x) => (
              <option key={x} value={x}>
                {QC_VI[x]}
              </option>
            ))}
          </select>
        </label>
        {qc === 'PARTIAL' && (
          <>
            <label>
              Khối lượng loại ra (gam)
              <input name="rejected_g" inputMode="numeric" defaultValue={line?.rejected_g ?? 0} />
            </label>
            <label>
              Số đơn vị loại ra
              <input name="rejected_units" inputMode="numeric" defaultValue={line?.rejected_units ?? 0} />
            </label>
          </>
        )}
        {qc !== 'PASS' && (
          <label>
            Lý do loại ra
            <input name="reject_reason" maxLength={500} defaultValue={line?.reject_reason ?? ''} />
          </label>
        )}
        {/* người không có quyền xem giá: không hiện ô giá (để trống ⇒ lô chờ giá) */}
        {receipt.can_see_price && (
          <>
            <label>
              Kiểu giá nhập
              <select value={priceMode} onChange={(e) => setPriceMode(e.target.value as 'none' | 'kg' | 'unit')}>
                <option value="none">Chưa có giá (Master Admin nhập sau)</option>
                <option value="kg">Đồng / kg</option>
                <option value="unit">Đồng / đơn vị mua (thùng, sọt…)</option>
              </select>
            </label>
            {priceMode !== 'none' && (
              <label>
                Giá nhập (đồng)
                <input
                  name="price"
                  inputMode="numeric"
                  defaultValue={(priceMode === 'kg' ? line?.invoice_price_per_kg : line?.invoice_price_per_unit) ?? ''}
                />
              </label>
            )}
          </>
        )}
        {units.length > 0 && (
          <label>
            Đơn vị mua
            <select name="sku_unit_id" defaultValue={line?.sku_unit?.id ?? ''}>
              <option value="">(không)</option>
              {units.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Hạn dùng — trống = ngày nhận + hạn dùng của mặt hàng
          <input name="expiry_date" type="date" defaultValue={line?.expiry_date ?? ''} />
        </label>
      </div>
      <div className="row">
        <button type="submit" disabled={busy}>
          {line ? 'Lưu dòng' : 'Thêm dòng'}
        </button>
        {line && (
          <button type="button" className="secondary" onClick={onCancelEdit}>
            Thôi sửa
          </button>
        )}
      </div>
    </form>
  );
}

/** Chi phí nhập (cước xe lạnh, bốc xếp…): phiếu tạm phân bổ khi hoàn thành; phiếu đã hoàn thành = chi phí đến muộn */
function Costs({
  receipt,
  types,
  busy,
  run,
  setErr,
  onSaved,
}: {
  receipt: Receipt;
  types: LandedCostType[] | null;
  busy: boolean;
  run: (fn: () => Promise<unknown>) => Promise<boolean>;
  setErr: (s: string) => void;
  onSaved: (r: Receipt) => void;
}) {
  const [type, setType] = useState('');
  /**
   * id khoản do máy khách sinh, GIỮ NGUYÊN khi gửi lại cùng nội dung (mất mạng sau khi máy chủ đã ghi ⇒ gửi lại trả kết quả
   * cũ, không ghi trùng chi phí đến muộn); đổi khi sửa nội dung form hoặc sau khi ghi thành công (review bảo mật lát 5).
   */
  const entryId = useRef(newId());
  const t = types?.find((x) => x.code === type);
  const canAdd = types !== null && receipt.status !== 'CANCELLED';

  function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const form = e.currentTarget;
    const amount = num(f.get('amount'));
    if (!type) return setErr('Chọn loại chi phí');
    if (!amount || Number.isNaN(amount)) return setErr('Ghi số tiền chi phí (đồng)');
    const method = String(f.get('method') ?? '') as AllocationMethod;
    const note = String(f.get('note') ?? '').trim();
    if (
      receipt.status === 'COMPLETED' &&
      !window.confirm('Phiếu đã hoàn thành: chi phí đến muộn sẽ phân bổ ngay vào các lô và không xóa được. Tiếp tục?')
    )
      return;
    void run(async () => {
      onSaved(
        await bff<Receipt>(`/api/admin/receipts/${receipt.id}/costs`, 'POST', {
          version: receipt.version,
          entry_id: entryId.current,
          type_code: type,
          amount,
          method,
          payer: String(f.get('payer') ?? 'OTHER'),
          ...(note ? { note } : {}),
        }),
      );
      entryId.current = newId();
      form.reset();
      setType('');
      return 'Đã thêm chi phí nhập';
    });
  }

  return (
    <div className="mt12">
      <h3>Chi phí nhập</h3>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Loại</th>
              <th>Số tiền</th>
              <th>Cách phân bổ</th>
              <th>Người thu</th>
              <th>Ghi chú</th>
              <th>Đã phân bổ</th>
              <th>
                <span className="sr-only">Thao tác</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {receipt.costs.map((c) => (
              <tr key={c.id}>
                <td>{c.type_name}</td>
                <td>{vnd(c.amount)}</td>
                <td>{METHOD_VI[c.method]}</td>
                <td>{PAYER_VI[c.payer]}</td>
                <td>{c.note ?? ''}</td>
                <td>{c.allocated_at ? dt(c.allocated_at) : 'Chưa (phân bổ khi hoàn thành)'}</td>
                <td>
                  {receipt.status === 'DRAFT' && types !== null && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          onSaved(
                            await bff<Receipt>(
                              `/api/admin/receipts/${receipt.id}/costs/${c.id}?version=${receipt.version}`,
                              'DELETE',
                            ),
                          );
                          return 'Đã xóa chi phí';
                        })
                      }
                    >
                      Xóa
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {!receipt.costs.length && (
              <tr>
                <td colSpan={7} className="muted">
                  Chưa có chi phí nhập
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {canAdd && (
        <form
          className="grid mt12"
          onSubmit={add}
          onChange={() => {
            entryId.current = newId();
          }}
        >
          <label>
            Loại chi phí
            <select value={type} onChange={(e) => setType(e.target.value)}>
              <option value="">— chọn —</option>
              {types.map((x) => (
                <option key={x.code} value={x.code}>
                  {x.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Số tiền (đồng)
            <input name="amount" inputMode="numeric" />
          </label>
          <label>
            Cách phân bổ
            <select name="method" key={`m-${type}`} defaultValue={t?.default_method ?? 'NET_WEIGHT'}>
              {(Object.keys(METHOD_VI) as AllocationMethod[])
                .filter((m) => m !== 'MANUAL' || receipt.status === 'DRAFT')
                .map((m) => (
                  <option key={m} value={m}>
                    {METHOD_VI[m]}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Người thu
            <select name="payer" key={`p-${type}`} defaultValue={t?.default_payer ?? 'OTHER'}>
              <option value="OTHER">{PAYER_VI.OTHER}</option>
              <option value="SUPPLIER">{PAYER_VI.SUPPLIER}</option>
            </select>
          </label>
          <label>
            Ghi chú
            <input name="note" maxLength={500} />
          </label>
          <div className="row">
            <button type="submit" disabled={busy}>
              {receipt.status === 'COMPLETED' ? 'Thêm chi phí đến muộn' : 'Thêm chi phí'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
