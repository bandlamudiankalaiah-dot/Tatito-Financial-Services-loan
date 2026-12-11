import crypto from 'crypto';
import { getJwtSecret } from '../middleware/auth.ts';

export interface NormalizedIndianMobile {
  tenDigit: string;
  e164: string;
  masked: string;
}

export function normalizeIndianMobile(raw: unknown): NormalizedIndianMobile | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const trimmed = String(raw).trim();
  // Disallow non-Indian explicit country codes (e.g. +1..., +44...)
  if (trimmed.startsWith('+') && !trimmed.startsWith('+91')) {
    return null;
  }

  const digits = trimmed.replace(/\D/g, '');
  let tenDigit = '';

  if (digits.length === 10) {
    tenDigit = digits;
  } else if (digits.length === 11 && digits.startsWith('0')) {
    tenDigit = digits.slice(1);
  } else if (digits.length === 12 && digits.startsWith('91')) {
    tenDigit = digits.slice(2);
  } else {
    return null;
  }

  // Standard Indian mobile numbers start with 6, 7, 8, or 9
  if (!/^[6-9]\d{9}$/.test(tenDigit)) {
    return null;
  }

  return {
    tenDigit,
    e164: `+91${tenDigit}`,
    masked: `+91 ******${tenDigit.slice(-4)}`,
  };
}

export type SmsProviderKind = 'twilio_verify' | 'twilio_sms' | 'fast2sms' | 'msg91' | 'custom' | 'none';

export interface SmsProviderConfig {
  configured: boolean;
  kind: SmsProviderKind;
  providerName: string;
}

function isRealEnvValue(val?: string): boolean {
  if (!val) return false;
  const v = val.trim();
  if (!v || v.length < 6) return false;
  const lower = v.toLowerCase();
  if (lower.startsWith('your_') || lower.includes('placeholder') || lower.startsWith('mock')) {
    return false;
  }
  return true;
}

export function getSmsProviderConfig(): SmsProviderConfig {
  const explicitProvider = (process.env.SMS_PROVIDER || '').trim().toLowerCase();

  const twilioSid = process.env.TWILIO_ACCOUNT_SID;
  const twilioToken = process.env.TWILIO_AUTH_TOKEN;
  const twilioVerifySid = process.env.TWILIO_VERIFY_SERVICE_SID;
  const twilioFrom = process.env.TWILIO_FROM_NUMBER;

  if (
    (explicitProvider === '' || explicitProvider === 'twilio' || explicitProvider === 'twilio_verify') &&
    isRealEnvValue(twilioSid) &&
    isRealEnvValue(twilioToken) &&
    isRealEnvValue(twilioVerifySid)
  ) {
    return {
      configured: true,
      kind: 'twilio_verify',
      providerName: 'Twilio Verify',
    };
  }

  if (
    (explicitProvider === '' || explicitProvider === 'twilio' || explicitProvider === 'twilio_sms') &&
    isRealEnvValue(twilioSid) &&
    isRealEnvValue(twilioToken) &&
    isRealEnvValue(twilioFrom)
  ) {
    return {
      configured: true,
      kind: 'twilio_sms',
      providerName: 'Twilio Programmable SMS',
    };
  }

  const smsKey = process.env.SMS_PROVIDER_KEY;
  if (explicitProvider === 'fast2sms' && isRealEnvValue(smsKey)) {
    return {
      configured: true,
      kind: 'fast2sms',
      providerName: 'Fast2SMS',
    };
  }

  if (explicitProvider === 'msg91' && isRealEnvValue(smsKey) && isRealEnvValue(process.env.MSG91_TEMPLATE_ID)) {
    return {
      configured: true,
      kind: 'msg91',
      providerName: 'MSG91',
    };
  }

  const customUrl = process.env.SMS_PROVIDER_URL;
  if (isRealEnvValue(customUrl) && isRealEnvValue(smsKey)) {
    try {
      const parsed = new URL(customUrl!.trim());
      if (parsed.protocol === 'https:' || (process.env.NODE_ENV === 'test' && parsed.protocol === 'http:')) {
        return {
          configured: true,
          kind: 'custom',
          providerName: process.env.SMS_PROVIDER_NAME?.trim() || 'Authorized SMS Gateway',
        };
      }
    } catch {
      // invalid URL stays unconfigured
    }
  }

  return {
    configured: false,
    kind: 'none',
    providerName: 'Unconfigured',
  };
}

interface OtpChallenge {
  id: string;
  phoneE164: string;
  tenDigit: string;
  userId: number;
  otpHash: string | null;
  providerKind: SmsProviderKind;
  providerName: string;
  providerMessageId: string;
  deliveryStatus: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
  maxAttempts: number;
  used: boolean;
}

interface SendRateState {
  lastSentAt: number;
  timestamps: number[];
}

const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const RESEND_COOLDOWN_MS = 30 * 1000; // 30 seconds
const RESEND_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_SENDS_IN_WINDOW = 4; // 1 initial + 3 resends
const MAX_VERIFY_ATTEMPTS = 5;

const challengesById = new Map<string, OtpChallenge>();
const consumedChallengeIds = new Set<string>();
const latestChallengeIdByPhone = new Map<string, string>();
const sendRateByPhone = new Map<string, SendRateState>();

interface SignedChallengePayload {
  id: string;
  phoneE164: string;
  tenDigit: string;
  userId: number;
  otpHash: string | null;
  providerKind: SmsProviderKind;
  providerName: string;
  expiresAt: number;
}

function signChallengeEnvelope(payload: SignedChallengePayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getJwtSecret())
    .update(`otp-challenge:${encoded}`)
    .digest('hex');
  return `otp1.${encoded}.${sig}`;
}

function verifyChallengeEnvelope(token: string): SignedChallengePayload | null {
  if (!token || !token.startsWith('otp1.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, encoded, sig] = parts;
  if (!encoded || !/^[0-9a-f]+$/i.test(sig || '')) return null;
  const expectedSig = crypto
    .createHmac('sha256', getJwtSecret())
    .update(`otp-challenge:${encoded}`)
    .digest('hex');
  if (!timingSafeHexEqual(sig.toLowerCase(), expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.id !== 'string' || typeof parsed.phoneE164 !== 'string') return null;
    return parsed as SignedChallengePayload;
  } catch {
    return null;
  }
}

function hashOtp(challengeId: string, phoneE164: string, otp: string): string {
  return crypto
    .createHmac('sha256', getJwtSecret())
    .update(`${challengeId}:${phoneE164}:${otp}`)
    .digest('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function generateSixDigitOtp(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

export class OtpServiceError extends Error {
  statusCode: number;
  code: string;
  extra: Record<string, any>;

  constructor(statusCode: number, code: string, message: string, extra: Record<string, any> = {}) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.extra = extra;
  }
}

async function dispatchSmsViaProvider(
  config: SmsProviderConfig,
  mobile: NormalizedIndianMobile,
  otp: string | null
): Promise<{ providerMessageId: string; deliveryStatus: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    if (config.kind === 'twilio_verify') {
      const sid = process.env.TWILIO_ACCOUNT_SID!.trim();
      const token = process.env.TWILIO_AUTH_TOKEN!.trim();
      const serviceSid = process.env.TWILIO_VERIFY_SERVICE_SID!.trim();
      const auth = Buffer.from(`${sid}:${token}`).toString('base64');

      const body = new URLSearchParams({
        To: mobile.e164,
        Channel: 'sms',
      });

      const res = await fetch(`https://verify.twilio.com/v2/Services/${encodeURIComponent(serviceSid)}/Verifications`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
        signal: controller.signal,
      });

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok || (data.status && !['pending', 'accepted', 'queued', 'sent'].includes(String(data.status).toLowerCase()))) {
        throw new OtpServiceError(502, 'SMS_PROVIDER_REJECTED', data.message || `SMS provider rejected verification request (HTTP ${res.status}).`, {
          provider: config.providerName,
          delivery_status: 'FAILED',
          provider_status: data.status || `HTTP_${res.status}`,
        });
      }

      return {
        providerMessageId: String(data.sid || `TV-${Date.now()}`),
        deliveryStatus: String(data.status || 'pending').toUpperCase(),
      };
    }

    if (config.kind === 'twilio_sms') {
      const sid = process.env.TWILIO_ACCOUNT_SID!.trim();
      const token = process.env.TWILIO_AUTH_TOKEN!.trim();
      const from = process.env.TWILIO_FROM_NUMBER!.trim();
      const auth = Buffer.from(`${sid}:${token}`).toString('base64');

      const body = new URLSearchParams({
        To: mobile.e164,
        From: from,
        Body: `Your Tatito Financial Services sign-in OTP is ${otp}. Valid for 5 minutes. Never share this code.`,
      });

      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
        signal: controller.signal,
      });

      const data: any = await res.json().catch(() => ({}));
      const statusLower = String(data.status || '').toLowerCase();
      if (!res.ok || data.error_code || statusLower === 'failed' || statusLower === 'undelivered') {
        throw new OtpServiceError(
          502,
          'SMS_PROVIDER_REJECTED',
          data.message || `SMS gateway rejected message delivery (HTTP ${res.status}).`,
          {
            provider: config.providerName,
            delivery_status: 'FAILED',
            provider_status: data.status || `HTTP_${res.status}`,
          }
        );
      }

      return {
        providerMessageId: String(data.sid || `SM-${Date.now()}`),
        deliveryStatus: String(data.status || 'queued').toUpperCase(),
      };
    }

    if (config.kind === 'fast2sms') {
      const res = await fetch('https://www.fast2sms.com/dev/bulkV2', {
        method: 'POST',
        headers: {
          authorization: process.env.SMS_PROVIDER_KEY!.trim(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          route: 'otp',
          variables_values: otp,
          numbers: mobile.tenDigit,
        }),
        signal: controller.signal,
      });

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok || data.return === false) {
        const errDetail = Array.isArray(data.message) ? data.message.join(', ') : data.message;
        throw new OtpServiceError(502, 'SMS_PROVIDER_REJECTED', errDetail || `Fast2SMS rejected OTP dispatch (HTTP ${res.status}).`, {
          provider: config.providerName,
          delivery_status: 'FAILED',
          provider_status: `HTTP_${res.status}`,
        });
      }

      return {
        providerMessageId: String(data.request_id || `F2S-${Date.now()}`),
        deliveryStatus: 'ACCEPTED',
      };
    }

    if (config.kind === 'msg91') {
      const res = await fetch('https://control.msg91.com/api/v5/otp', {
        method: 'POST',
        headers: {
          authkey: process.env.SMS_PROVIDER_KEY!.trim(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          template_id: process.env.MSG91_TEMPLATE_ID!.trim(),
          mobile: `91${mobile.tenDigit}`,
          otp,
        }),
        signal: controller.signal,
      });

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok || String(data.type || '').toLowerCase() === 'error') {
        throw new OtpServiceError(502, 'SMS_PROVIDER_REJECTED', data.message || `MSG91 rejected OTP dispatch (HTTP ${res.status}).`, {
          provider: config.providerName,
          delivery_status: 'FAILED',
          provider_status: data.type || `HTTP_${res.status}`,
        });
      }

      return {
        providerMessageId: String(data.request_id || `MSG91-${Date.now()}`),
        deliveryStatus: 'ACCEPTED',
      };
    }

    if (config.kind === 'custom') {
      const res = await fetch(process.env.SMS_PROVIDER_URL!.trim(), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.SMS_PROVIDER_KEY!.trim()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          to: mobile.e164,
          mobile: mobile.tenDigit,
          sender_id: process.env.SMS_SENDER_ID?.trim() || 'TATITO',
          otp,
          message: `Your Tatito Financial Services sign-in OTP is ${otp}. Valid for 5 minutes.`,
        }),
        signal: controller.signal,
      });

      const data: any = await res.json().catch(() => ({}));
      const statusLower = String(data.status || '').toLowerCase();
      if (!res.ok || statusLower === 'failed' || statusLower === 'rejected' || data.accepted === false) {
        throw new OtpServiceError(
          502,
          'SMS_PROVIDER_REJECTED',
          data.detail || data.message || data.error || `SMS gateway rejected delivery (HTTP ${res.status}).`,
          {
            provider: config.providerName,
            delivery_status: 'FAILED',
            provider_status: data.status || `HTTP_${res.status}`,
          }
        );
      }

      return {
        providerMessageId: String(data.message_id || data.sid || `SMS-${Date.now()}`),
        deliveryStatus: String(data.delivery_status || data.status || 'ACCEPTED').toUpperCase(),
      };
    }

    throw new OtpServiceError(503, 'SMS_PROVIDER_NOT_CONFIGURED', 'SMS provider is not configured on the server.', {
      provider_configured: false,
      delivery_status: 'NOT_CONFIGURED',
    });
  } catch (err: any) {
    if (err instanceof OtpServiceError) throw err;
    const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError';
    throw new OtpServiceError(
      502,
      'SMS_PROVIDER_UNREACHABLE',
      isTimeout
        ? `Timed out waiting for ${config.providerName} to accept the SMS request.`
        : `Could not reach ${config.providerName} to deliver SMS OTP.`,
      {
        provider: config.providerName,
        delivery_status: 'FAILED',
      }
    );
  } finally {
    clearTimeout(timeout);
  }
}

async function checkTwilioVerifyCode(mobile: NormalizedIndianMobile, otp: string): Promise<boolean> {
  const sid = process.env.TWILIO_ACCOUNT_SID!.trim();
  const token = process.env.TWILIO_AUTH_TOKEN!.trim();
  const serviceSid = process.env.TWILIO_VERIFY_SERVICE_SID!.trim();
  const auth = Buffer.from(`${sid}:${token}`).toString('base64');

  const body = new URLSearchParams({
    To: mobile.e164,
    Code: otp,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`https://verify.twilio.com/v2/Services/${encodeURIComponent(serviceSid)}/VerificationCheck`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: controller.signal,
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 404 || res.status === 400) return false;
      throw new OtpServiceError(502, 'SMS_PROVIDER_UNREACHABLE', 'Unable to verify OTP with Twilio Verify gateway.');
    }
    return String(data.status || '').toLowerCase() === 'approved';
  } finally {
    clearTimeout(timeout);
  }
}

export async function sendLoginOtpChallenge(params: {
  mobile: NormalizedIndianMobile;
  userId: number;
}) {
  const { mobile, userId } = params;
  const now = Date.now();

  const rateState = sendRateByPhone.get(mobile.e164) || { lastSentAt: 0, timestamps: [] };
  const recentTimestamps = rateState.timestamps.filter((t) => now - t < RESEND_WINDOW_MS);

  if (rateState.lastSentAt > 0 && now - rateState.lastSentAt < RESEND_COOLDOWN_MS) {
    const retryAfter = Math.ceil((RESEND_COOLDOWN_MS - (now - rateState.lastSentAt)) / 1000);
    throw new OtpServiceError(
      429,
      'OTP_RESEND_COOLDOWN',
      `Please wait ${retryAfter} seconds before requesting another OTP.`,
      { retry_after_seconds: retryAfter }
    );
  }

  if (recentTimestamps.length >= MAX_SENDS_IN_WINDOW) {
    throw new OtpServiceError(
      429,
      'OTP_RESEND_LIMIT',
      'Maximum OTP resend limit reached for this mobile number. Please wait 15 minutes before trying again.'
    );
  }

  const config = getSmsProviderConfig();
  if (!config.configured) {
    throw new OtpServiceError(
      503,
      'SMS_PROVIDER_NOT_CONFIGURED',
      'SMS OTP service is not configured on the server. Configure TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER (or TWILIO_VERIFY_SERVICE_SID / SMS_PROVIDER_KEY) in server environment variables.',
      {
        provider_configured: false,
        delivery_status: 'NOT_CONFIGURED',
      }
    );
  }

  const rawId = crypto.randomUUID();
  const otp = config.kind === 'twilio_verify' ? null : generateSixDigitOtp();
  const otpHash = otp ? hashOtp(rawId, mobile.e164, otp) : null;
  const expiresAt = now + OTP_TTL_MS;
  const challengeId = signChallengeEnvelope({
    id: rawId,
    phoneE164: mobile.e164,
    tenDigit: mobile.tenDigit,
    userId,
    otpHash,
    providerKind: config.kind,
    providerName: config.providerName,
    expiresAt,
  });

  // Execute external SMS provider call BEFORE recording rate limits or active challenge.
  // If delivery fails or is rejected, limits are not burned and no active challenge is stored.
  const delivery = await dispatchSmsViaProvider(config, mobile, otp);

  // Invalidate previous unconsumed challenge for this phone
  const prevChallengeId = latestChallengeIdByPhone.get(mobile.e164);
  if (prevChallengeId) {
    const prev = challengesById.get(prevChallengeId);
    if (prev) {
      prev.used = true;
      consumedChallengeIds.add(prev.id);
    }
  }

  const challenge: OtpChallenge = {
    id: rawId,
    phoneE164: mobile.e164,
    tenDigit: mobile.tenDigit,
    userId,
    otpHash,
    providerKind: config.kind,
    providerName: config.providerName,
    providerMessageId: delivery.providerMessageId,
    deliveryStatus: delivery.deliveryStatus,
    createdAt: now,
    expiresAt,
    attempts: 0,
    maxAttempts: MAX_VERIFY_ATTEMPTS,
    used: false,
  };

  challengesById.set(challengeId, challenge);
  latestChallengeIdByPhone.set(mobile.e164, challengeId);
  sendRateByPhone.set(mobile.e164, {
    lastSentAt: now,
    timestamps: [...recentTimestamps, now],
  });

  return {
    challengeId,
    provider: config.providerName,
    providerMessageId: delivery.providerMessageId,
    deliveryStatus: delivery.deliveryStatus,
    expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
    resendAvailableInSeconds: Math.floor(RESEND_COOLDOWN_MS / 1000),
  };
}

export async function verifyLoginOtpChallenge(params: {
  mobile: NormalizedIndianMobile;
  otp: string;
  challengeId?: string;
}): Promise<{ userId: number; provider: string; challengeId: string }> {
  const { mobile, otp, challengeId } = params;
  const cleanOtp = String(otp || '').trim();
  if (!/^\d{6}$/.test(cleanOtp)) {
    throw new OtpServiceError(400, 'OTP_FORMAT_INVALID', 'Please enter a valid 6-digit numeric OTP.');
  }

  const resolvedId = challengeId ? String(challengeId).trim() : latestChallengeIdByPhone.get(mobile.e164);
  let challenge = resolvedId ? challengesById.get(resolvedId) : undefined;

  if (!challenge && resolvedId) {
    const restoredPayload = verifyChallengeEnvelope(resolvedId);
    if (restoredPayload) {
      if (consumedChallengeIds.has(restoredPayload.id)) {
        throw new OtpServiceError(
          400,
          'OTP_ALREADY_USED',
          'This OTP has already been used or replaced. Please request a new OTP.'
        );
      }
      challenge = {
        id: restoredPayload.id,
        phoneE164: restoredPayload.phoneE164,
        tenDigit: restoredPayload.tenDigit,
        userId: restoredPayload.userId,
        otpHash: restoredPayload.otpHash,
        providerKind: restoredPayload.providerKind,
        providerName: restoredPayload.providerName,
        providerMessageId: 'serverless-restored',
        deliveryStatus: 'ACCEPTED',
        createdAt: Date.now(),
        expiresAt: restoredPayload.expiresAt,
        attempts: 0,
        maxAttempts: MAX_VERIFY_ATTEMPTS,
        used: false,
      };
      challengesById.set(resolvedId, challenge);
    }
  }

  if (!challenge || challenge.phoneE164 !== mobile.e164) {
    throw new OtpServiceError(
      400,
      'OTP_NOT_REQUESTED',
      'No active OTP login request found for this mobile number. Please click Send OTP first.'
    );
  }

  if (challenge.used || consumedChallengeIds.has(challenge.id)) {
    throw new OtpServiceError(
      400,
      'OTP_ALREADY_USED',
      'This OTP has already been used or replaced. Please request a new OTP.'
    );
  }

  if (Date.now() > challenge.expiresAt) {
    challenge.used = true;
    consumedChallengeIds.add(challenge.id);
    throw new OtpServiceError(
      400,
      'OTP_EXPIRED',
      'This OTP has expired. Please request a new OTP.'
    );
  }

  if (challenge.attempts >= challenge.maxAttempts) {
    challenge.used = true;
    consumedChallengeIds.add(challenge.id);
    throw new OtpServiceError(
      429,
      'OTP_MAX_ATTEMPTS',
      'Maximum verification attempts exceeded for this OTP. Please request a new OTP.'
    );
  }

  let matched = false;
  if (challenge.providerKind === 'twilio_verify') {
    matched = await checkTwilioVerifyCode(mobile, cleanOtp);
  } else if (challenge.otpHash) {
    const candidateHash = hashOtp(challenge.id, mobile.e164, cleanOtp);
    matched = timingSafeHexEqual(candidateHash, challenge.otpHash);
  }

  if (!matched) {
    challenge.attempts += 1;
    const remaining = Math.max(0, challenge.maxAttempts - challenge.attempts);
    if (remaining === 0) {
      challenge.used = true;
      consumedChallengeIds.add(challenge.id);
      throw new OtpServiceError(
        429,
        'OTP_MAX_ATTEMPTS',
        'Too many incorrect OTP attempts. This OTP is locked — please request a new OTP.',
        { attempts_remaining: 0 }
      );
    }
    throw new OtpServiceError(
      400,
      'OTP_INVALID',
      `Invalid OTP code. ${remaining} attempt(s) remaining.`,
      { attempts_remaining: remaining }
    );
  }

  // Enforce single-use
  challenge.used = true;
  consumedChallengeIds.add(challenge.id);
  if (resolvedId && latestChallengeIdByPhone.get(mobile.e164) === resolvedId) {
    latestChallengeIdByPhone.delete(mobile.e164);
  }

  return {
    userId: challenge.userId,
    provider: challenge.providerName,
    challengeId: resolvedId || challenge.id,
  };
}

// Test-only utilities (never exposed over HTTP)
export function _testOnlyForceExpireChallenge(challengeId: string) {
  if (process.env.NODE_ENV !== 'test') return;
  const ch = challengesById.get(challengeId);
  if (ch) ch.expiresAt = Date.now() - 1000;
}

export function _testOnlyResetOtpStore() {
  if (process.env.NODE_ENV !== 'test') return;
  challengesById.clear();
  consumedChallengeIds.clear();
  latestChallengeIdByPhone.clear();
  sendRateByPhone.clear();
}

export function _testOnlySimulateColdStart() {
  if (process.env.NODE_ENV !== 'test') return;
  challengesById.clear();
  latestChallengeIdByPhone.clear();
}

export function _testOnlyBypassResendCooldown(phoneE164: string) {
  if (process.env.NODE_ENV !== 'test') return;
  const state = sendRateByPhone.get(phoneE164);
  if (state) state.lastSentAt = Date.now() - RESEND_COOLDOWN_MS - 1000;
}
