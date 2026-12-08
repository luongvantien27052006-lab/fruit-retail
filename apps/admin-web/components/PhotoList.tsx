'use client';
import { useState } from 'react';
import { bff, errorText } from '../lib/client/api';
import { dt } from '../lib/client/format';
import type { Photo } from '../lib/client/inventory';
import { Alert } from './Alert';

/**
 * Ảnh gắn trên chứng từ kho (CP06 lát 7): mỗi ảnh một nút "Tải ảnh" — xin đường dẫn tải 60 giây THEO PHIẾU
 * (`<base>/<file_id>/download-url` — người đọc được phiếu, kể cả người duyệt, xem được ảnh nhân viên chụp) rồi tải về
 * (kho file trả kiểu tải xuống ⇒ trình duyệt lưu file, trang hiện tại giữ nguyên). Chỉ đi tới đường dẫn http(s).
 */
export function PhotoList({
  photos,
  base,
  lineLabel,
}: {
  photos: Photo[];
  /** ví dụ "/api/admin/spoilages/<id>/photos" */
  base: string;
  lineLabel?: (lineId: string) => string;
}) {
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  if (!photos.length) return <p className="muted">Chưa có ảnh</p>;

  async function download(fileId: string) {
    setErr('');
    setBusy(true);
    try {
      const r = await bff<{ url: string }>(`${base}/${fileId}/download-url`);
      const u = new URL(r.url);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return setErr('Đường dẫn ảnh không hợp lệ');
      window.location.assign(u.toString());
    } catch (x) {
      setErr(errorText(x));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Alert text={err} />
      <ul className="plain">
        {photos.map((p, i) => (
          <li key={p.file_id}>
            Ảnh {i + 1}
            {p.role === 'DOCUMENT' ? ' — chứng từ giao' : p.role === 'GOODS' ? ' — thùng hàng' : ''}
            {p.line_id ? ` (dòng ${lineLabel?.(p.line_id) ?? 'của phiếu'})` : ' (cả phiếu)'} — chụp lúc{' '}
            {dt(p.captured_at)}{' '}
            <button
              type="button"
              className="secondary"
              disabled={busy}
              aria-label={`Tải ảnh ${i + 1}`}
              onClick={() => void download(p.file_id)}
            >
              Tải ảnh
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
