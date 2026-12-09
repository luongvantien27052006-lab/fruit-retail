import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';
import { v7 as uuidv7 } from 'uuid';
import { PiiCipher } from '../auth/pii-cipher';
import { escapeLike } from '../catalog/catalog-rules';
import type { Principal } from '../common/access';
import { AuditOutboxService, type Tx } from '../common/audit-outbox.service';
import { AppError } from '../common/errors';
import type { RequestStore } from '../common/request-context';
import type { WholesaleCustomer } from '../generated/prisma/client';
import { maskPhone, normalizeSupplierPhone } from '../org/suppliers.service';
import { invalid, nextSerial, notFound, versionConflict, wholesaleWrite } from './wholesale-db';

export interface CustomerCreate {
  name: string;
  contact_name?: string | null;
  phone?: string | null;
  address?: string | null;
  tax_code?: string | null;
  price_list_id?: string | null;
  credit_limit?: number | null;
  payment_terms_days?: number;
  note?: string | null;
}
export type CustomerUpdate = Partial<CustomerCreate> & { version: number; archived?: boolean };

/** AAD gắn bản mã với đúng dòng + cột (ADR-015) */
export const wholesalePhoneAad = (id: string) => `wholesale_customers:phone_enc:${id}`;
export const wholesaleAddressAad = (id: string) => `wholesale_customers:address_enc:${id}`;

/**
 * Khách sỉ (CP16 lát 2, §9). SĐT + địa chỉ mã hóa AES-256-GCM (ADR-015); SĐT có HMAC tra cứu riêng không gian
 * `wholesale_phone:`. Danh sách: SĐT che, không địa chỉ; chi tiết: đầy đủ (người soạn / giao cần gọi khách). Số dư chỉ đổi
 * qua sổ công nợ (DB ép). Audit không chứa SĐT / địa chỉ / tên người liên hệ / ghi chú — chỉ tên trường đổi (`changed_pii`).
 */
@Injectable()
export class WholesaleCustomersService {
  constructor(
    @Inject(TransactionHost) private readonly txHost: Tx,
    private readonly ao: AuditOutboxService,
    private readonly cipher: PiiCipher,
    private readonly cls: ClsService<RequestStore>,
  ) {}

  private get tx() {
    return this.txHost.tx;
  }

  private principal(): Principal {
    const p = this.cls.get('principal');
    if (!p) throw new AppError('AUTHENTICATION_REQUIRED', 'Cần đăng nhập');
    return p;
  }

  private phoneOf(c: WholesaleCustomer) {
    return c.phoneEnc ? this.cipher.decrypt(c.phoneEnc, wholesalePhoneAad(c.id)).toString('utf8') : null;
  }
  private addressOf(c: WholesaleCustomer) {
    return c.addressEnc ? this.cipher.decrypt(c.addressEnc, wholesaleAddressAad(c.id)).toString('utf8') : null;
  }
  private phoneHash(e164: string) {
    return this.cipher.hmac(`wholesale_phone:${e164}`);
  }
  private normalizePhone(raw: string) {
    const p = normalizeSupplierPhone(raw);
    if (!p) throw invalid('Số điện thoại không hợp lệ', { field: 'phone' });
    return p;
  }

  private base(c: WholesaleCustomer) {
    return {
      id: c.id,
      code: c.code,
      name: c.name,
      price_list_id: c.priceListId,
      credit_limit: c.creditLimit === null ? null : Number(c.creditLimit),
      payment_terms_days: c.paymentTermsDays,
      archived_at: c.archivedAt?.toISOString() ?? null,
    };
  }

  private wire(c: WholesaleCustomer & { priceList?: { code: string; name: string } | null }, full: boolean) {
    const phone = this.phoneOf(c);
    return {
      ...this.base(c),
      price_list_name: c.priceList?.name ?? null,
      tax_code: c.taxCode,
      contact_name: c.contactName,
      phone: full ? phone : null,
      phone_masked: phone ? maskPhone(phone) : null,
      address: full ? this.addressOf(c) : null,
      note: full ? c.note : null,
      /** dương = khách còn nợ; âm = khách trả trước */
      balance_amount: Number(c.balanceAmount),
      over_credit_limit: c.creditLimit !== null && c.balanceAmount > c.creditLimit,
      version: c.version,
      created_at: c.createdAt.toISOString(),
      updated_at: c.updatedAt.toISOString(),
    };
  }

  async list(q: { q?: string; include_archived: boolean; with_debt: boolean; limit: number; after?: string }) {
    const term = q.q?.trim();
    const phone = term ? normalizeSupplierPhone(term) : null;
    const rows = await this.tx.wholesaleCustomer.findMany({
      where: {
        // còn nợ: hiện cả khách đã lưu trữ — khoản phải thu không được biến khỏi danh sách nợ
        ...(q.include_archived || q.with_debt ? {} : { archivedAt: null }),
        ...(q.with_debt ? { balanceAmount: { gt: 0 } } : {}),
        ...(q.after ? { code: { gt: q.after } } : {}),
        ...(term
          ? {
              OR: [
                { name: { contains: escapeLike(term), mode: 'insensitive' as const } },
                { code: { contains: escapeLike(term.toUpperCase()) } },
                ...(phone ? [{ phoneHash: this.phoneHash(phone) }] : []),
              ],
            }
          : {}),
      },
      include: { priceList: { select: { code: true, name: true } } },
      // mã KS0001…: đệm 4 chữ số ⇒ thứ tự chữ = thứ tự số (tới 9999)
      orderBy: { code: 'asc' },
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((c) => this.wire(c, false)),
      next_after: rows.length > q.limit ? (page.at(-1)?.code ?? null) : null,
    };
  }

  async get(id: string) {
    const c = await this.tx.wholesaleCustomer.findUnique({
      where: { id },
      include: { priceList: { select: { code: true, name: true } } },
    });
    if (!c) throw notFound('Không tìm thấy khách sỉ');
    return this.wire(c, true);
  }

  /** Bảng giá gán cho khách phải có thật và chưa lưu trữ (khóa chia sẻ: chặn lưu trữ song song). */
  private async assertPriceList(id: string) {
    const r = await this.tx.$queryRaw<{ archived: boolean }[]>`
      SELECT archived_at IS NOT NULL AS archived FROM core.wholesale_price_lists WHERE id = ${id}::uuid FOR SHARE`;
    if (!r[0]) throw invalid('Không tìm thấy bảng giá sỉ', { field: 'price_list_id' });
    if (r[0].archived) throw invalid('Bảng giá sỉ đã lưu trữ', { field: 'price_list_id' });
  }

  async create(b: CustomerCreate) {
    if (b.price_list_id) await this.assertPriceList(b.price_list_id);
    const id = uuidv7();
    const phone = b.phone ? this.normalizePhone(b.phone) : null;
    const code = await nextSerial(this.tx, 'KS');
    await wholesaleWrite(() =>
      this.tx.wholesaleCustomer.create({
        data: {
          id,
          code,
          name: b.name,
          contactName: b.contact_name ?? null,
          phoneEnc: phone ? this.cipher.encrypt(phone, wholesalePhoneAad(id)) : null,
          phoneHash: phone ? this.phoneHash(phone) : null,
          addressEnc: b.address ? this.cipher.encrypt(b.address, wholesaleAddressAad(id)) : null,
          taxCode: b.tax_code ?? null,
          priceListId: b.price_list_id ?? null,
          creditLimit: b.credit_limit === undefined || b.credit_limit === null ? null : BigInt(b.credit_limit),
          paymentTermsDays: b.payment_terms_days ?? 0,
          note: b.note ?? null,
          createdBy: this.principal().userId,
        },
      }),
    );
    const c = await this.tx.wholesaleCustomer.findUniqueOrThrow({
      where: { id },
      include: { priceList: { select: { code: true, name: true } } },
    });
    const changed = (['phone', 'address', 'contact_name', 'tax_code', 'note'] as const).filter((k) => b[k]);
    await this.ao.recordAudit({
      action: 'wholesale_customer.create',
      resourceType: 'wholesale_customer',
      resourceId: id,
      after: { ...this.base(c), changed_pii: changed },
    });
    return this.wire(c, true);
  }

  async update(id: string, b: CustomerUpdate) {
    // FOR NO KEY UPDATE — không xung đột khóa khóa ngoại của đơn / bút toán đang chèn (CP16 §1)
    const locked = await this.tx.$queryRaw<{ version: number }[]>`
      SELECT version FROM core.wholesale_customers WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
    if (!locked[0]) throw notFound('Không tìm thấy khách sỉ');
    if (locked[0].version !== b.version) throw versionConflict(locked[0].version);
    const before = await this.tx.wholesaleCustomer.findUniqueOrThrow({ where: { id } });
    const archivedAfter = b.archived === undefined ? before.archivedAt !== null : b.archived;
    const listAfter = b.price_list_id === undefined ? before.priceListId : b.price_list_id;
    // khách đang hoạt động không được gắn bảng giá đã lưu trữ — kể cả khi bỏ lưu trữ khách mà không đổi bảng giá
    if (!archivedAfter && listAfter && (listAfter !== before.priceListId || before.archivedAt !== null))
      await this.assertPriceList(listAfter);
    if (b.archived === true && !before.archivedAt) {
      const open = await this.tx.wholesaleOrder.count({
        where: { customerId: id, status: { in: ['DRAFT', 'CONFIRMED', 'PICKING', 'READY', 'DELIVERING'] } },
      });
      if (open > 0)
        throw invalid('Khách sỉ còn đơn chưa xong — xóa đơn tạm, hủy hoặc giao xong các đơn trước khi lưu trữ', {
          field: 'archived',
        });
    }
    if (b.archived === true && !before.archivedAt && before.balanceAmount !== 0n)
      throw invalid('Khách sỉ còn công nợ (hoặc tiền trả trước) — đối soát về 0 trước khi lưu trữ', {
        field: 'archived',
      });
    const phone = b.phone === undefined ? undefined : b.phone === null ? null : this.normalizePhone(b.phone);
    await wholesaleWrite(() =>
      this.tx.wholesaleCustomer.update({
        where: { id },
        data: {
          name: b.name,
          contactName: b.contact_name,
          ...(phone !== undefined
            ? {
                phoneEnc: phone ? this.cipher.encrypt(phone, wholesalePhoneAad(id)) : null,
                phoneHash: phone ? this.phoneHash(phone) : null,
              }
            : {}),
          ...(b.address !== undefined
            ? { addressEnc: b.address ? this.cipher.encrypt(b.address, wholesaleAddressAad(id)) : null }
            : {}),
          taxCode: b.tax_code,
          priceListId: b.price_list_id,
          creditLimit:
            b.credit_limit === undefined ? undefined : b.credit_limit === null ? null : BigInt(b.credit_limit),
          paymentTermsDays: b.payment_terms_days,
          note: b.note,
          archivedAt: b.archived === undefined ? undefined : b.archived ? (before.archivedAt ?? new Date()) : null,
          version: { increment: 1 },
        },
      }),
    );
    const c = await this.tx.wholesaleCustomer.findUniqueOrThrow({
      where: { id },
      include: { priceList: { select: { code: true, name: true } } },
    });
    const changed = (['phone', 'address', 'contact_name', 'tax_code', 'note'] as const).filter(
      (k) => b[k] !== undefined,
    );
    await this.ao.recordAudit({
      action: 'wholesale_customer.update',
      resourceType: 'wholesale_customer',
      resourceId: id,
      before: this.base(before),
      after: { ...this.base(c), changed_pii: changed },
    });
    return this.wire(c, true);
  }
}
