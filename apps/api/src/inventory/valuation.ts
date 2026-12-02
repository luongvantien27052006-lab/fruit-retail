import { stockBase, type SaleUnitType } from '../catalog/catalog-rules';

/** chia làm tròn nửa lên (số không âm) */
export const roundDiv = (a: bigint, d: bigint) => (a * 2n + d) / (2n * d);

export interface BatchCost {
  invoiceAmount: bigint | null;
  landedExtraAmount: bigint;
  qtyInG: bigint;
  qtyInUnits: number;
}

/**
 * Giá trị của một phần lô (tiền hàng + chi phí nhập) theo tỷ lệ lượng nhập: hàng đếm theo đơn vị, hàng cân theo gam; có
 * dấu theo lượng. Lô chờ giá ⇒ null (không đoán giá).
 */
export function batchValue(b: BatchCost, t: string, g: bigint, u: number): bigint | null {
  if (b.invoiceAmount == null) return null;
  const count = stockBase(t as SaleUnitType) === 'COUNT';
  const [num, den] = count ? [BigInt(u), BigInt(b.qtyInUnits)] : [g, b.qtyInG];
  if (den <= 0n || num === 0n) return 0n;
  const neg = num < 0n;
  const v = roundDiv((b.invoiceAmount + b.landedExtraAmount) * (neg ? -num : num), den);
  return neg ? -v : v;
}
