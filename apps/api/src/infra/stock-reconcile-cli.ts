import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { reconcile } from '../inventory/reconcile';

/**
 * Lệnh đối soát sổ kho: `pnpm --filter @fruit/api reconcile` (sau `build`). Đọc `DATABASE_URL_APP`; chạy trong MỘT
 * transaction REPEATABLE READ chỉ đọc (hai phần kiểm cùng một ảnh chụp, không ghi gì). Mã thoát: 0 = khớp; 1 = lệch (in
 * chi tiết dạng JSON); 2 = lỗi chạy.
 */
async function main(): Promise<number> {
  const url = process.env['DATABASE_URL_APP'];
  if (!url) {
    console.error('Thiếu biến môi trường DATABASE_URL_APP');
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
    console.log(JSON.stringify(r, null, 2));
    if (r.truncated) console.log('Danh sách lệch dài hơn 1.000 dòng — chỉ in 1.000 dòng đầu mỗi loại.');
    if (r.pieceDrift.length)
      console.log(
        `Cảnh báo: ${r.pieceDrift.length} số dư hàng cân theo quả còn gam mà hết quả (hoặc ngược lại) — kiểm kê để dọn.`,
      );
    if (r.pendingSpoilage.length)
      console.log(
        `Cảnh báo: ${r.pendingSpoilage.length} phiếu hủy liên kết phiếu kiểm đã hoàn thành chưa hoàn thành — lượng hủy chưa trừ kho.`,
      );
    console.log(
      r.ok ? 'Sổ kho khớp: tổng phát sinh = số dư; trạng thái lô đúng.' : 'Sổ kho LỆCH — xem chi tiết ở trên.',
    );
    return r.ok ? 0 : 1;
  } finally {
    await db.$disconnect();
  }
}

main().then(
  (code) => {
    process.exitCode = code; // không gọi process.exit: để đầu ra (ống dẫn) xả hết
  },
  (e: unknown) => {
    console.error('Đối soát lỗi:', e instanceof Error ? e.message : e);
    process.exitCode = 2;
  },
);
