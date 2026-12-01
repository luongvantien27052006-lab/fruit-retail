import { AppError } from '../common/errors';

export const ALLOCATION_METHODS = ['NET_WEIGHT', 'VALUE', 'CONTAINERS', 'EQUAL', 'MANUAL'] as const;
export type AllocationMethod = (typeof ALLOCATION_METHODS)[number];
export const COST_PAYERS = ['SUPPLIER', 'OTHER'] as const;

/** Tên tiếng Việt của cách phân bổ (thông báo lỗi, màn hình) */
export const METHOD_VI: Record<AllocationMethod, string> = {
  NET_WEIGHT: 'theo khối lượng tịnh',
  VALUE: 'theo giá trị hàng',
  CONTAINERS: 'theo số thùng',
  EQUAL: 'chia đều theo dòng',
  MANUAL: 'chỉ định tay',
};

/** Dữ liệu một lô dùng làm trọng số phân bổ */
export interface AllocTarget {
  batchId: string;
  lineId: string;
  grams: number;
  containers: number;
  /** tiền hàng; NULL ⇒ lô chờ giá */
  value: bigint | null;
}

/**
 * Chia `total` đồng theo trọng số — phương pháp phần dư lớn nhất: mỗi lô nhận phần nguyên, số đồng còn thiếu cộng lần lượt
 * cho lô có phần lẻ lớn nhất; bằng nhau thì lô có id nhỏ hơn trước (nhất quán, không phụ thuộc thứ tự truyền vào). Tổng
 * phần chia LUÔN đúng bằng `total`.
 */
export function largestRemainder(total: bigint, weights: { key: string; w: bigint }[]): Map<string, bigint> {
  const sum = weights.reduce((s, x) => s + x.w, 0n);
  if (sum <= 0n) throw new Error('tổng trọng số phải dương');
  const parts = weights.map((x) => ({ key: x.key, base: (total * x.w) / sum, rem: (total * x.w) % sum }));
  let left = total - parts.reduce((s, p) => s + p.base, 0n);
  parts
    .slice()
    .sort((a, b) => (a.rem === b.rem ? (a.key < b.key ? -1 : 1) : a.rem > b.rem ? -1 : 1))
    .forEach((p) => {
      if (left > 0n) {
        p.base += 1n;
        left -= 1n;
      }
    });
  return new Map(parts.map((p) => [p.key, p.base]));
}

/**
 * Phân bổ một khoản chi phí nhập vào các lô của phiếu (§21.3.5). Chỉ định tay: `manual` theo id dòng nhận, tổng phải đúng số
 * tiền khoản. Không có trọng số dùng được (ví dụ phân bổ theo giá trị mà lô còn chờ giá) ⇒ lỗi 400 nêu rõ cách khác.
 */
export function allocateCost(
  amount: bigint,
  method: AllocationMethod,
  targets: AllocTarget[],
  manual?: { line_id: string; amount: number }[],
): Map<string, bigint> {
  if (!targets.length) throw bad('Phiếu không có lô nào nhận chi phí (mọi dòng không đạt)');
  if (method === 'MANUAL') {
    if (!manual?.length) throw bad('Phân bổ chỉ định tay cần ghi số tiền cho từng dòng');
    const byLine = new Map(targets.map((t) => [t.lineId, t.batchId]));
    const out = new Map<string, bigint>();
    for (const m of manual) {
      const b = byLine.get(m.line_id);
      if (!b) throw bad('Dòng chỉ định không thuộc phiếu hoặc không tạo lô', { line_id: m.line_id });
      if (out.has(b)) throw bad('Một dòng chỉ ghi một lần', { line_id: m.line_id });
      out.set(b, BigInt(m.amount));
    }
    const sum = [...out.values()].reduce((s, x) => s + x, 0n);
    // không in số tiền: người ghi giá chưa chắc có quyền xem giá (review bảo mật lát 3)
    if (sum !== amount) throw bad('Tổng số tiền chỉ định tay phải đúng bằng số tiền của khoản chi phí');
    return out;
  }
  const w = targets.map((t) => ({
    key: t.batchId,
    w:
      method === 'NET_WEIGHT'
        ? BigInt(t.grams)
        : method === 'CONTAINERS'
          ? BigInt(t.containers)
          : method === 'EQUAL'
            ? 1n
            : (t.value ?? -1n),
  }));
  if (method === 'VALUE' && w.some((x) => x.w < 0n))
    throw bad('Có lô chưa có giá nhập — không phân bổ theo giá trị được; chọn cách khác hoặc nhập giá trước');
  if (w.reduce((s, x) => s + x.w, 0n) <= 0n)
    throw bad(`Không phân bổ ${METHOD_VI[method]} được vì tổng bằng 0 — chọn cách phân bổ khác`);
  return largestRemainder(amount, w);
}

const bad = (message: string, details: Record<string, unknown> = {}) =>
  new AppError('INVALID_REQUEST', message, details);
