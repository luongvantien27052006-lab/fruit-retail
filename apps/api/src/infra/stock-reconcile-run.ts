import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { reconcile } from '../inventory/reconcile';

/**
 * Thân lệnh đối soát sổ kho (tách khỏi `stock-reconcile-cli.ts` để kiểm thử chạy đúng đường lệnh thật): chạy trong MỘT
 * transaction REPEATABLE READ chỉ đọc (hai phần kiểm cùng một ảnh chụp, không ghi gì). Trả mã thoát: 0 = khớp; 1 = lệch
 * (in chi tiết dạng JSON); 2 = lỗi chạy (thiếu đường kết nối, không kết nối được…).
 */
export async function runReconcile(
  url: string | undefined,
  out: (s: string) => void = console.log,
  err: (s: string) => void = console.error,
): Promise<number> {
  if (!url) {
    err('Thiếu biến môi trường DATABASE_URL_APP');
    return 2;
  }
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 1 }), errorFormat: 'minimal' });
  try {
    const r = await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return reconcile(tx);
      },
      { isolationLevel: 'RepeatableRead', timeout: 600_000, maxWait: 30_000 },
    );
    out(JSON.stringify(r, null, 2));
    if (r.truncated) out('Danh sách lệch dài hơn 1.000 dòng — chỉ in 1.000 dòng đầu mỗi loại.');
    if (r.pieceDrift.length)
      out(`Cảnh báo: ${r.pieceDrift.length} số dư hàng cân theo quả còn gam mà hết quả (hoặc ngược lại) — kiểm kê để dọn.`);
    if (r.pendingSpoilage.length)
      out(
        `Cảnh báo: ${r.pendingSpoilage.length} phiếu hủy liên kết phiếu kiểm đã hoàn thành chưa hoàn thành — lượng hủy chưa trừ kho.`,
      );
    out(r.ok ? 'Sổ kho khớp: tổng phát sinh = số dư; trạng thái lô đúng.' : 'Sổ kho LỆCH — xem chi tiết ở trên.');
    return r.ok ? 0 : 1;
  } catch (e) {
    err(`Đối soát lỗi: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  } finally {
    await db.$disconnect();
  }
}
