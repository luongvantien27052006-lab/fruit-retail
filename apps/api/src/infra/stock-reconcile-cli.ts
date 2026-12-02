import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { reconcile } from '../inventory/reconcile';

/**
 * Lệnh đối soát sổ kho: `pnpm --filter @fruit/api reconcile` (sau `build`). Đọc `DATABASE_URL_APP` (role app_rw — chỉ
 * đọc). Thoát mã 0 = khớp; 1 = lệch (in chi tiết dạng JSON); 2 = lỗi chạy.
 */
async function main(): Promise<number> {
  const url = process.env['DATABASE_URL_APP'];
  if (!url) {
    console.error('Thiếu biến môi trường DATABASE_URL_APP');
    return 2;
  }
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 1 }), errorFormat: 'minimal' });
  try {
    const r = await reconcile(db);
    console.log(JSON.stringify(r, null, 2));
    console.log(
      r.ok ? 'Sổ kho khớp: tổng phát sinh = số dư; trạng thái lô đúng.' : 'Sổ kho LỆCH — xem chi tiết ở trên.',
    );
    return r.ok ? 0 : 1;
  } finally {
    await db.$disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error('Đối soát lỗi:', e instanceof Error ? e.message : e);
    process.exit(2);
  },
);
