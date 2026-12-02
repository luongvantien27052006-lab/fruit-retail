import { AppError } from '../common/errors';
import type { Tx } from '../common/audit-outbox.service';

/** ảnh phải chụp trong 48 giờ trước khi gắn (không dùng ảnh cũ) */
export const PHOTO_MAX_AGE_MS = 48 * 3_600_000;
/** tối đa ảnh trên một chứng từ */
export const MAX_PHOTOS = 20;
/** thời điểm chụp (máy khách khai) phải trong 10 phút trước lúc xin tải lên */
const CAPTURE_SKEW_MS = 10 * 60_000;

type Db = Tx['tx'];

/**
 * Kiểm một ảnh bằng chứng trước khi gắn vào chứng từ kho (ADR-014): khóa dòng file (gọi SAU khóa chứng từ — hai lần gắn
 * đồng thời cùng một ảnh không cùng lọt kiểm "chưa gắn"), file của chính người gắn, đã tải xong, đúng loại, chụp bằng
 * camera của ứng dụng, tuổi đo theo giờ máy chủ lúc xin tải lên (≤ 48 giờ; thời điểm chụp máy khách khai phải sát lúc
 * tải), không trùng mã băm ảnh đã có, chưa gắn chứng từ nào.
 */
export async function assertEvidencePhoto(
  db: Db,
  userId: string,
  fileId: string,
  kinds: readonly string[],
  kindLabel: string,
) {
  // chỉ khóa file của chính người gắn (không giữ khóa file của người khác)
  await db.$queryRaw`SELECT id FROM core.files WHERE id = ${fileId}::uuid AND created_by = ${userId}::uuid FOR UPDATE`;
  const f = await db.file.findUnique({
    where: { id: fileId },
    select: {
      id: true,
      kind: true,
      status: true,
      createdBy: true,
      capturedAt: true,
      createdAt: true,
      captureSource: true,
      duplicateOfId: true,
    },
  });
  // không phân biệt "không có" với "của người khác" (không dò được file của người khác)
  if (!f || f.createdBy !== userId)
    throw new AppError('RESOURCE_NOT_FOUND', 'Không tìm thấy file', { field: 'file_id' });
  if (f.status !== 'READY') throw invalid('File chưa tải lên xong (chưa hoàn tất)');
  if (!kinds.includes(f.kind) || f.captureSource !== 'CAMERA')
    throw invalid(`Cần ảnh chụp trực tiếp bằng camera của ứng dụng (${kindLabel})`);
  const now = Date.now();
  const up = f.createdAt.getTime();
  if (
    up < now - PHOTO_MAX_AGE_MS ||
    !f.capturedAt ||
    f.capturedAt.getTime() < up - CAPTURE_SKEW_MS ||
    f.capturedAt.getTime() > up + 300_000
  )
    throw invalid('Ảnh phải chụp ngay trước khi tải lên và trong 48 giờ gần đây');
  if (f.duplicateOfId) throw invalid('Ảnh trùng một ảnh đã tải trước đó — chụp ảnh mới');
  if (await db.fileLink.findFirst({ where: { fileId }, select: { fileId: true } }))
    throw invalid('Ảnh đã gắn vào chứng từ khác');
}

const invalid = (message: string) => new AppError('INVALID_REQUEST', message, { field: 'file_id' });
