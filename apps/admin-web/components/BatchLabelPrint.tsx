'use client';
import { useRef, useState, type FormEvent } from 'react';
import { csrfToken } from '../lib/client/api';
import { Alert } from './Alert';

/**
 * In tem lô mã QR (CP05 lát 5): FORM POST vào khung riêng qua /bff/labels (kind = batch) — như tem giá kệ: khung sandbox
 * không chạy mã, chỉ cho nút In gọi print().
 */
export function BatchLabelPrint({ batchIds, frameName }: { batchIds: string[]; frameName: string }) {
  const payload = useRef<HTMLInputElement>(null);
  const csrf = useRef<HTMLInputElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [shown, setShown] = useState(false);
  const [err, setErr] = useState('');

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    if (!batchIds.length) {
      e.preventDefault();
      setErr('Chưa có lô nào để in');
      return;
    }
    const f = new FormData(e.currentTarget);
    const body = {
      kind: 'batch',
      batch_ids: batchIds,
      copies: Number(f.get('copies') ?? 1),
      layout: String(f.get('layout') ?? 'A4_24'),
    };
    setErr('');
    if (payload.current) payload.current.value = JSON.stringify(body);
    if (csrf.current) csrf.current.value = csrfToken();
    setLoaded(false);
    setShown(true);
  }

  function print() {
    try {
      frame.current?.contentWindow?.print();
    } catch {
      setErr('Không mở được hộp in — bấm chuột phải vào trang tem rồi chọn In');
    }
  }

  return (
    <div className="mt12">
      <Alert text={err} />
      <form method="post" action="/bff/labels" target={frameName} onSubmit={onSubmit} className="row">
        <input type="hidden" name="payload" ref={payload} />
        <input type="hidden" name="csrf" ref={csrf} />
        <label>
          Số tem mỗi lô
          <input name="copies" type="number" min={1} max={20} defaultValue={1} />
        </label>
        <label>
          Khổ
          <select name="layout" defaultValue="A4_24">
            <option value="A4_24">A4 — 24 tem (3 × 8)</option>
            <option value="A4_10">A4 — 10 tem lớn (2 × 5)</option>
          </select>
        </label>
        <button type="submit">Tạo trang tem lô ({batchIds.length} lô)</button>
        <button type="button" className="secondary" disabled={!loaded} onClick={print}>
          In
        </button>
      </form>
      <iframe
        ref={frame}
        name={frameName}
        title="Trang tem lô"
        className="labels mt12"
        hidden={!shown}
        // KHÔNG allow-scripts: trang tem không chạy mã; allow-same-origin chỉ để nút In gọi print()
        sandbox="allow-same-origin allow-modals"
        onLoad={() => setLoaded(!!frame.current?.contentDocument?.querySelector('.page'))}
      />
    </div>
  );
}
