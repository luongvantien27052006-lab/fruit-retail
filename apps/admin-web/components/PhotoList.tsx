'use client';
import { useState } from 'react';
import { bff, errorText } from '../lib/client/api';
import { Alert } from './Alert';
import { dt } from '../lib/client/format';
import type { Photo } from '../lib/client/inventory';

/**
 * Ảnh gắn trên chứng từ kho (CP06 lát 7): mỗi ảnh một nút "Xem ảnh" — xin đường dẫn tải 60 giây rồi mở ở thẻ mới. Mở thẻ
 * trống NGAY lúc bấm (trình duyệt chặn cửa sổ mở sau một lần chờ mạng), cắt `opener`, chỉ chuyển tới đường dẫn http(s).
 */
export function PhotoList({ photos, lineLabel }: { photos: Photo[]; lineLabel?: (lineId: string) => string }) {
  const [err, setErr] = useState('');
  if (!photos.length) return <p className="muted">Chưa có ảnh</p>;

  async function open(fileId: string) {
    setErr('');
    const w = window.open('about:blank', '_blank');
    if (w) w.opener = null;
    try {
      const r = await bff<{ url: string }>(`/api/files/${fileId}/download-url`);
      const u = new URL(r.url);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Đường dẫn ảnh không hợp lệ');
      if (w) w.location.href = u.toString();
      else setErr('Trình duyệt chặn mở thẻ mới — cho phép cửa sổ bật lên rồi bấm lại');
    } catch (x) {
      w?.close();
      setErr(errorText(x));
    }
  }

  return (
    <>
      <Alert text={err} />
      <ul className="plain">
        {photos.map((p, i) => (
          <li key={p.file_id}>
            Ảnh {i + 1}
            {p.line_id ? ` (dòng ${lineLabel?.(p.line_id) ?? 'của phiếu'})` : ' (cả phiếu)'} — chụp lúc{' '}
            {dt(p.captured_at)}{' '}
            <button type="button" className="secondary" onClick={() => void open(p.file_id)}>
              Xem ảnh
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
