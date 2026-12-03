'use client';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { bff } from '../lib/client/api';
import type { Location, Store, Warehouse } from '../lib/client/types';

/**
 * Chọn vị trí nhận / trả: trước chọn kho tổng hoặc cửa hàng, sau chọn vị trí trong đó (bỏ vị trí "đang vận chuyển").
 * Trả id vị trí qua `onChange`; ô ẩn `name` mang giá trị để form đọc được. `optional`: dùng làm bộ lọc (để trống được);
 * `withTransit`: hiện cả vị trí "đang vận chuyển" (xem tồn trên đường). `label`: chữ đặt trước nhãn (ví dụ "Nơi xuất").
 */
export function LocationPicker({
  name,
  onChange,
  optional = false,
  withTransit = false,
  label = '',
}: {
  name: string;
  onChange?: (id: string) => void;
  optional?: boolean;
  withTransit?: boolean;
  label?: string;
}) {
  const [owners, setOwners] = useState<{ key: string; label: string }[]>([]);
  const [owner, setOwner] = useState('');
  const [locs, setLocs] = useState<Location[]>([]);
  const [loc, setLoc] = useState('');
  const cb = useRef(onChange);
  useLayoutEffect(() => {
    cb.current = onChange;
  });

  useEffect(() => {
    let live = true;
    void Promise.all([
      bff<{ items: Warehouse[] }>('/api/admin/warehouses').catch(() => ({ items: [] as Warehouse[] })),
      bff<{ items: Store[] }>('/api/admin/stores').catch(() => ({ items: [] as Store[] })),
    ]).then(([w, s]) => {
      if (!live) return;
      setOwners([
        ...w.items.map((x) => ({ key: `warehouse_id=${x.id}`, label: `Kho tổng ${x.code} — ${x.name}` })),
        ...s.items.map((x) => ({ key: `store_id=${x.id}`, label: `Cửa hàng ${x.code} — ${x.name}` })),
      ]);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    setLoc('');
    cb.current?.('');
    if (!owner) {
      setLocs([]);
      return;
    }
    bff<{ items: Location[] }>(`/api/admin/locations?${owner}`)
      .then((r) => live && setLocs(r.items.filter((x) => withTransit || x.type !== 'IN_TRANSIT')))
      .catch(() => live && setLocs([]));
    return () => {
      live = false;
    };
  }, [owner, withTransit]);

  return (
    <>
      <label>
        {label ? `${label}: kho / cửa hàng` : 'Kho / cửa hàng'}
        <select name={`${name}__owner`} value={owner} onChange={(e) => setOwner(e.target.value)} required={!optional}>
          <option value="">{optional ? '— tất cả —' : '— chọn —'}</option>
          {owners.map((o) => (
            <option key={o.key} value={o.key}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        {label ? `${label}: vị trí` : 'Vị trí'}
        <select
          name={name}
          value={loc}
          required={!optional}
          onChange={(e) => {
            setLoc(e.target.value);
            onChange?.(e.target.value);
          }}
        >
          <option value="">{optional ? '— tất cả —' : '— chọn —'}</option>
          {locs.map((l) => (
            <option key={l.id} value={l.id}>
              {l.code} — {l.name}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}
