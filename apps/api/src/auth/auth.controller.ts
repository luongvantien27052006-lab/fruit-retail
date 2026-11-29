import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ClsService } from 'nestjs-cls';
import { z } from 'zod';
import {
  AllowWithoutMfa,
  Authenticated,
  MfaChallenge,
  OwnTransaction,
  type Principal,
  Public,
  RequireStepUp,
} from '../common/access';
import { AppError } from '../common/errors';
import { RateLimit } from '../common/rate-limit';
import type { RequestStore } from '../common/request-context';
import { ZodPipe } from '../common/zod.pipe';
import { AuthService } from './auth.service';
import { CustomerAuthService } from './customer-auth.service';
import { DeviceProofSchema, ENROLLMENT_CODE_RE } from './device-proof';
import { PosDeviceService } from './pos-device.service';
import { StaffAuthService } from './staff-auth.service';
import { MAX_SECRET_LEN } from './password';

const totpCode = z.string().regex(/^\d{6}$/, 'mã 6 chữ số');
const LoginBody = z
  .object({ email: z.string().min(3).max(254), password: z.string().min(1).max(MAX_SECRET_LEN) })
  .strict();
const CodeBody = z.object({ code: totpCode }).strict();
const RecoverBody = z.object({ recovery_code: z.string().min(16).max(40) }).strict();
const RefreshBody = z
  .object({ refresh_token: z.string().min(1).max(128), device_proof: DeviceProofSchema.optional() })
  .strict();
export const STAFF_CODE_RE = /^[A-Za-z0-9_-]{1,32}$/;
const PinBody = z
  .object({
    staff_code: z.string().regex(STAFF_CODE_RE, 'mã nhân viên 1–32 ký tự chữ/số/_/-'),
    pin: z.string().regex(/^\d{6}$/, 'Mã số cá nhân 6 chữ số'),
    device_proof: DeviceProofSchema,
  })
  .strict();
const RegisterBody = z
  .object({
    enrollment_code: z.string().regex(ENROLLMENT_CODE_RE, 'mã ghi danh XXXX-XXXX-XXXX do quản lý cấp'),
    name: z.string().trim().min(1).max(100),
    platform: z.enum(['windows', 'android']),
    public_key: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'khóa Ed25519 thô 32 byte, base64url'),
    device_proof: DeviceProofSchema,
  })
  .strict();
const PhoneField = z
  .string()
  .min(9)
  .max(20)
  .regex(/^[+\d .-]+$/, 'số điện thoại');
const OtpRequestBody = z.object({ phone: PhoneField }).strict();
const OtpVerifyBody = z.object({ phone: PhoneField, code: z.string().regex(/^\d{6}$/, 'mã 6 chữ số') }).strict();
const PasswordBody = z
  .object({
    current_password: z.string().min(1).max(MAX_SECRET_LEN),
    new_password: z.string().min(1).max(MAX_SECRET_LEN),
  })
  .strict();
const EmptyBody = z.object({}).strict().default({});

const OWN_TX = 'luồng xác thực: lần sai phải được ghi (đếm sai/khóa/thu hồi) dù request trả lỗi';
const OWN_TX_HASH = 'băm mã khôi phục (Argon2) trước khi mở transaction — không giữ kết nối khi chờ suất';
const MFA_BEARER_RE = /^Bearer ([A-Za-z0-9_-]{43})$/;

/** /v1/auth/* — Master/Viewer (SEC1, SEC2, SEC4, SEC5 — ADR-021), nhân viên POS (SEC3 — ADR-022). Khách SĐT + OTP (SEC6 — ADR-023). */
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly staffAuth: StaffAuthService,
    private readonly customerAuth: CustomerAuthService,
    private readonly devices: PosDeviceService,
    private readonly cls: ClsService<RequestStore>,
  ) {}

  private principal(): Principal {
    const p = this.cls.get('principal');
    if (!p) throw new AppError('AUTHENTICATION_REQUIRED', 'Cần đăng nhập');
    return p;
  }

  @Public()
  @OwnTransaction(OWN_TX)
  @RateLimit('auth.login')
  @Post('login')
  @HttpCode(200)
  login(@Body(new ZodPipe(LoginBody)) b: z.infer<typeof LoginBody>) {
    return this.auth.login(b.email, b.password);
  }

  @MfaChallenge()
  @OwnTransaction(OWN_TX)
  @RateLimit('auth.mfa')
  @Post('2fa/verify')
  @HttpCode(200)
  verify(@Req() req: Request, @Body(new ZodPipe(CodeBody)) b: z.infer<typeof CodeBody>) {
    return this.auth.verifyMfa(mfaChallenge(req), b.code);
  }

  @MfaChallenge()
  @OwnTransaction(OWN_TX)
  @RateLimit('auth.mfa')
  @Post('2fa/recover')
  @HttpCode(200)
  recover(@Req() req: Request, @Body(new ZodPipe(RecoverBody)) b: z.infer<typeof RecoverBody>) {
    return this.auth.recover(mfaChallenge(req), b.recovery_code);
  }

  @Authenticated()
  @AllowWithoutMfa()
  @Post('2fa/setup')
  @HttpCode(200)
  setup(@Body(new ZodPipe(EmptyBody)) body: unknown) {
    void body; // chỉ kiểm thân rỗng (strict)
    return this.auth.setupTotp(this.principal());
  }

  @Authenticated()
  @AllowWithoutMfa()
  @OwnTransaction(OWN_TX_HASH)
  @Post('2fa/confirm')
  @HttpCode(200)
  confirm(@Body(new ZodPipe(CodeBody)) b: z.infer<typeof CodeBody>) {
    return this.auth.confirmTotp(this.principal(), b.code);
  }

  @Authenticated()
  @RequireStepUp()
  @OwnTransaction(OWN_TX_HASH)
  @Post('2fa/recovery-codes')
  @HttpCode(200)
  recoveryCodes(@Body(new ZodPipe(EmptyBody)) body: unknown) {
    void body;
    return this.auth.regenerateRecoveryCodes(this.principal());
  }

  @Authenticated()
  @OwnTransaction(OWN_TX)
  @RateLimit('auth.step_up')
  @Post('step-up')
  @HttpCode(200)
  stepUp(@Body(new ZodPipe(CodeBody)) b: z.infer<typeof CodeBody>) {
    return this.auth.stepUp(this.principal(), b.code);
  }

  @Public()
  @OwnTransaction(OWN_TX)
  @RateLimit('auth.refresh')
  @Post('refresh')
  @HttpCode(200)
  refresh(@Body(new ZodPipe(RefreshBody)) b: z.infer<typeof RefreshBody>) {
    return this.auth.refresh(b.refresh_token, b.device_proof);
  }

  /** SEC3: mã NV + PIN trên thiết bị ACTIVE, kèm X-Device-Id + chữ ký thiết bị (ADR-022) */
  @Public()
  @OwnTransaction(OWN_TX)
  @RateLimit('auth.pin')
  @Post('pin')
  @HttpCode(200)
  pin(@Body(new ZodPipe(PinBody)) b: z.infer<typeof PinBody>) {
    return this.staffAuth.pinLogin(b);
  }

  /** Thiết bị POS tự đăng ký khóa công khai ⇒ PENDING chờ Master/cửa hàng trưởng kích hoạt */
  @Public()
  @RateLimit('auth.device_register')
  @Post('devices/register')
  @HttpCode(201)
  register(@Body(new ZodPipe(RegisterBody)) b: z.infer<typeof RegisterBody>) {
    return this.devices.register(b);
  }

  /** SEC6: gửi OTP 6 số (hạn 5 phút) tới SĐT khách; cùng phản hồi dù SĐT đã có tài khoản hay chưa */
  @Public()
  @OwnTransaction('gửi OTP: ghi mã (commit) trước rồi mới gọi nhà cung cấp — không giữ transaction khi gửi')
  @RateLimit('auth.otp_request')
  @Post('otp/request')
  @HttpCode(200)
  otpRequest(@Body(new ZodPipe(OtpRequestBody)) b: z.infer<typeof OtpRequestBody>) {
    return this.customerAuth.request(b.phone);
  }

  /** SEC6: xác minh OTP ⇒ phiên khách (60 ngày tuyệt đối, refresh không gia hạn); lần đầu ⇒ tạo tài khoản khách */
  @Public()
  @OwnTransaction(OWN_TX)
  @RateLimit('auth.otp_verify')
  @Post('otp/verify')
  @HttpCode(200)
  otpVerify(@Body(new ZodPipe(OtpVerifyBody)) b: z.infer<typeof OtpVerifyBody>) {
    return this.customerAuth.verify(b.phone, b.code);
  }

  /** NC-22: đổi mật khẩu — đi được khi chưa có 2FA (mật khẩu tạm phải đổi trước khi đăng ký 2FA) */
  @Authenticated()
  @AllowWithoutMfa()
  @OwnTransaction(OWN_TX)
  @RateLimit('auth.password')
  @Post('password')
  @HttpCode(200)
  password(@Body(new ZodPipe(PasswordBody)) b: z.infer<typeof PasswordBody>) {
    return this.auth.changePassword(this.principal(), b.current_password, b.new_password);
  }

  @Authenticated()
  @AllowWithoutMfa()
  @Post('logout')
  @HttpCode(200)
  async logout(@Body(new ZodPipe(EmptyBody)) body: unknown) {
    void body;
    await this.auth.logout(this.principal());
    return { ok: true };
  }

  @Authenticated()
  @Get('sessions')
  sessions() {
    return this.auth.listSessions(this.principal());
  }

  @Authenticated()
  @Delete('sessions/:id')
  @HttpCode(204)
  async revoke(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.auth.revokeOwnSession(this.principal(), id);
  }
}

function mfaChallenge(req: Request): string {
  const m = MFA_BEARER_RE.exec(req.headers.authorization ?? '');
  if (!m?.[1])
    throw new AppError('MFA_CHALLENGE_INVALID', 'Thiếu token thử thách xác thực hai lớp (Authorization: Bearer)');
  return m[1];
}
