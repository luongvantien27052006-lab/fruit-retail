import { runReconcile } from './stock-reconcile-run';

/**
 * Lệnh đối soát sổ kho: `pnpm --filter @fruit/api reconcile` (sau `build`). Đọc `DATABASE_URL_APP`. Mã thoát: 0 = khớp;
 * 1 = lệch (in chi tiết dạng JSON); 2 = lỗi chạy. Thân lệnh ở `stock-reconcile-run.ts`.
 */
void runReconcile(process.env['DATABASE_URL_APP']).then((code) => {
  process.exitCode = code; // không gọi process.exit: để đầu ra (ống dẫn) xả hết
});
