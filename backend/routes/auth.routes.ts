import { Router } from 'express';
import type { Request, Response } from 'express';
import { dbRepository, logAudit } from '../../database/db.ts';
import { generateToken, hashPassword, verifyPassword, requireAuth, revokeToken, type AuthenticatedRequest } from '../middleware/auth.ts';
import { authRateLimiter, resetAuthRateLimit } from '../middleware/rateLimiter.ts';
import { superStore, recordUserSessionAndHistory } from '../services/superStore.ts';
import {
  normalizeIndianMobile,
  sendLoginOtpChallenge,
  verifyLoginOtpChallenge,
  OtpServiceError,
} from '../services/smsOtpService.ts';

const router = Router();

// POST /api/auth/register
router.post('/register', authRateLimiter, async (req: Request, res: Response) => {
  try {
    const { full_name, email, phone, password, role, city, state, annual_income } = req.body;

    if (!full_name || !email || !phone || !password) {
      return res.status(400).json({ error: 'Validation Error', detail: 'full_name, email, phone, and password are required' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(String(email).trim())) {
      return res.status(400).json({ error: 'Validation Error', detail: 'Please provide a valid email address' });
    }

    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Validation Error', detail: 'Password must be at least 6 characters long' });
    }

    // Explicitly reject any attempt to self-assign elevated administrative or credit officer roles
    if (role && (role === 'admin' || role === 'super_admin' || role === 'credit_officer')) {
      return res.status(403).json({
        error: 'Forbidden',
        detail: 'Administrative and Credit Officer roles cannot be self-assigned via public registration. Contact the system administrator.'
      });
    }

    const cleanEmail = String(email).toLowerCase().trim();
    const existing = await dbRepository.users.findByEmail(cleanEmail);
    if (existing) {
      return res.status(409).json({ error: 'Conflict', detail: 'An account with this email already exists' });
    }

    const hashedPassword = await hashPassword(password);

    const normalizedMobile = normalizeIndianMobile(phone);

    // Public registration strictly assigns 'customer' role
    const newUser = await dbRepository.users.create({
      full_name: full_name.trim(),
      email: cleanEmail,
      phone: normalizedMobile ? normalizedMobile.e164 : phone.trim(),
      password_hash: hashedPassword,
      role: 'customer',
      wallet_balance: 25000.00
    });

    await dbRepository.profiles.upsert(newUser.id, {
      city: city || 'Kadapa',
      state: state || 'Andhra Pradesh',
      annual_income: parseFloat(annual_income) || 750000.00,
      occupation_type: 'Salaried'
    });

    await dbRepository.notifications.create({
      user_id: newUser.id,
      title: 'Welcome to Tatito Financial Services!',
      message: 'Your account has been registered. You can explore borrowing, investing in mutual funds, and trading.',
      category: 'general'
    });

    recordUserSessionAndHistory({
      userId: newUser.id,
      emailOrPhone: cleanEmail,
      channel: 'PASSWORD_REGISTER',
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      status: 'SUCCESS'
    });
    logAudit(newUser.id, 'REGISTER', 'users', String(newUser.id), { email: cleanEmail, role: newUser.role });

    const token = generateToken(newUser);
    const { password_hash: _, ...safeUser } = newUser;

    return res.status(201).json({
      access_token: token,
      token_type: 'bearer',
      user: safeUser
    });
  } catch (err: any) {
    if (err.statusCode === 503) {
      return res.status(503).json({ error: 'Service Unavailable', detail: err.message });
    }
    console.error('Register error:', err);
    return res.status(500).json({ error: 'Internal Error', detail: err.message });
  }
});

// POST /api/auth/login
router.post('/login', authRateLimiter, async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Bad Request', detail: 'Email and password are required' });
    }

    const cleanEmail = email.toLowerCase().trim();
    const user = await dbRepository.users.findByEmail(cleanEmail);

    if (!user) {
      return res.status(401).json({ error: 'Unauthorized', detail: 'Invalid email or password' });
    }

    const isValid = await verifyPassword(password, user.password_hash);
    if (!isValid) {
      recordUserSessionAndHistory({
        userId: user.id,
        emailOrPhone: cleanEmail,
        channel: 'PASSWORD',
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        status: 'FAILED'
      });
      return res.status(401).json({ error: 'Unauthorized', detail: 'Invalid email or password' });
    }

    if (!user.is_active) {
      return res.status(403).json({ error: 'Forbidden', detail: 'Account has been deactivated. Contact branch.' });
    }

    resetAuthRateLimit(req);
    const token = generateToken(user);
    const { password_hash: _, ...safeUser } = user;

    recordUserSessionAndHistory({
      userId: user.id,
      emailOrPhone: cleanEmail,
      channel: 'PASSWORD',
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      status: 'SUCCESS'
    });
    logAudit(user.id, 'LOGIN', 'users', String(user.id), { ip: req.ip });

    return res.json({
      access_token: token,
      token_type: 'bearer',
      user: safeUser
    });
  } catch (err: any) {
    if (err.statusCode === 503) {
      return res.status(503).json({ error: 'Service Unavailable', detail: err.message });
    }
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Internal Error', detail: err.message });
  }
});

// POST /api/auth/request-otp (Real SMS OTP Delivery via configured server SMS gateway)
router.post('/request-otp', authRateLimiter, async (req: Request, res: Response) => {
  try {
    const normalized = normalizeIndianMobile(req.body?.mobile);
    if (!normalized) {
      return res.status(400).json({
        error: 'Validation Error',
        code: 'INVALID_MOBILE',
        detail: 'Please provide a valid 10-digit Indian mobile number (with or without +91).'
      });
    }

    const user = await dbRepository.users.findByPhone(normalized.e164);
    if (!user) {
      return res.status(404).json({
        error: 'Account Not Found',
        code: 'MOBILE_NOT_REGISTERED',
        detail: `No registered account found for ${normalized.masked}. Please register first.`
      });
    }

    if (!user.is_active) {
      return res.status(403).json({
        error: 'Forbidden',
        code: 'ACCOUNT_DISABLED',
        detail: 'Account has been deactivated. Contact branch.'
      });
    }

    const dispatch = await sendLoginOtpChallenge({
      mobile: normalized,
      userId: user.id
    });

    logAudit(user.id, 'LOGIN_OTP_SENT', 'users', String(user.id), {
      provider: dispatch.provider,
      delivery_status: dispatch.deliveryStatus,
      mobile_masked: normalized.masked
    });

    return res.json({
      status: 'OTP_SENT',
      provider: dispatch.provider,
      delivery_status: dispatch.deliveryStatus,
      provider_message_id: dispatch.providerMessageId,
      challenge_id: dispatch.challengeId,
      mobile_e164: normalized.e164,
      mobile_masked: normalized.masked,
      expires_in_seconds: dispatch.expiresInSeconds,
      resend_available_in_seconds: dispatch.resendAvailableInSeconds,
      message: `Verification OTP sent to ${normalized.masked} via ${dispatch.provider} (${dispatch.deliveryStatus}).`
    });
  } catch (err: any) {
    if (err instanceof OtpServiceError) {
      return res.status(err.statusCode).json({
        error: err.code === 'SMS_PROVIDER_NOT_CONFIGURED' ? 'SMS Provider Not Configured' : 'OTP Request Failed',
        code: err.code,
        detail: err.message,
        ...err.extra
      });
    }
    if (err.statusCode === 503) {
      return res.status(503).json({ error: 'Service Unavailable', detail: err.message });
    }
    return res.status(500).json({ error: 'OTP Request Failed', detail: 'Unable to process OTP request right now.' });
  }
});

// POST /api/auth/login-otp (Mobile OTP Verification & Session Sign-In)
router.post('/login-otp', authRateLimiter, async (req: Request, res: Response) => {
  try {
    const { mobile, otp, challenge_id } = req.body || {};
    const normalized = normalizeIndianMobile(mobile);
    if (!normalized) {
      return res.status(400).json({
        error: 'Validation Error',
        code: 'INVALID_MOBILE',
        detail: 'Valid 10-digit Indian mobile number (+91) is required.'
      });
    }

    const verification = await verifyLoginOtpChallenge({
      mobile: normalized,
      otp: String(otp || ''),
      challengeId: challenge_id ? String(challenge_id) : undefined
    });

    const user = await dbRepository.users.findById(verification.userId);
    if (!user) {
      return res.status(404).json({
        error: 'Account Not Found',
        code: 'MOBILE_NOT_REGISTERED',
        detail: 'Registered user account not found.'
      });
    }

    if (!user.is_active) {
      return res.status(403).json({
        error: 'Forbidden',
        code: 'ACCOUNT_DISABLED',
        detail: 'Account has been deactivated. Contact branch.'
      });
    }

    resetAuthRateLimit(req);
    const token = generateToken(user);
    const { password_hash: _, ...safeUser } = user;

    recordUserSessionAndHistory({
      userId: user.id,
      emailOrPhone: normalized.e164,
      channel: 'MOBILE_OTP_SMS',
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      status: 'SUCCESS'
    });
    logAudit(user.id, 'LOGIN_OTP_VERIFIED', 'users', String(user.id), {
      mobile_masked: normalized.masked,
      provider: verification.provider
    });

    return res.json({
      access_token: token,
      token_type: 'bearer',
      delivery_provider: verification.provider,
      user: safeUser
    });
  } catch (err: any) {
    if (err instanceof OtpServiceError) {
      return res.status(err.statusCode).json({
        error: 'OTP Verification Failed',
        code: err.code,
        detail: err.message,
        ...err.extra
      });
    }
    if (err.statusCode === 503) {
      return res.status(503).json({ error: 'Service Unavailable', detail: err.message });
    }
    return res.status(err.statusCode || 500).json({ error: 'OTP Login Failed', detail: err.message });
  }
});

// POST /api/auth/change-password
router.post('/change-password', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password || String(new_password).length < 8) {
      return res.status(400).json({
        error: 'Validation Error',
        detail: 'Current password and a new password of at least 8 characters are required.'
      });
    }

    const user = await dbRepository.users.findById(req.user!.userId);
    if (!user) return res.status(404).json({ error: 'Not Found', detail: 'User not found' });

    const matches = await verifyPassword(String(current_password), user.password_hash);
    if (!matches) {
      return res.status(401).json({ error: 'Unauthorized', detail: 'Current password is incorrect.' });
    }

    const newHash = await hashPassword(String(new_password));
    await dbRepository.users.updatePassword(user.id, newHash);
    logAudit(user.id, 'CHANGE_PASSWORD', 'users', String(user.id), { status: 'UPDATED' });

    return res.json({
      status: 'PASSWORD_CHANGED',
      message: 'Your account password has been updated securely.'
    });
  } catch (err: any) {
    return res.status(500).json({ error: 'Internal Error', detail: err.message });
  }
});

// GET /api/auth/sessions
router.get('/sessions', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const existing = superStore.sessionsByUser.get(req.user!.userId) || [
    {
      id: `sess-current-${req.user!.userId}`,
      user_id: req.user!.userId,
      device: 'Active Tatito Web Browser',
      ip: req.ip || '127.0.0.1',
      channel: 'JWT_BEARER',
      is_active: true,
      last_active_at: new Date().toISOString(),
      created_at: new Date().toISOString()
    }
  ];
  return res.json({ sessions: existing });
});

// DELETE /api/auth/sessions/:id
router.delete('/sessions/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const list = superStore.sessionsByUser.get(req.user!.userId) || [];
  const target = list.find((s) => s.id === req.params.id);
  if (target) {
    target.is_active = false;
  }
  logAudit(req.user!.userId, 'REVOKE_SESSION', 'user_sessions', req.params.id, {});
  return res.json({ status: 'SESSION_REVOKED', session_id: req.params.id });
});

// GET /api/auth/login-history
router.get('/login-history', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const history = superStore.loginHistoryByUser.get(req.user!.userId) || [
    {
      id: `lgh-seed-${req.user!.userId}`,
      user_id: req.user!.userId,
      email_or_phone: req.user!.email,
      channel: 'PASSWORD',
      device: 'Tatito Web Browser',
      ip: req.ip || '127.0.0.1',
      status: 'SUCCESS',
      created_at: new Date().toISOString()
    }
  ];
  return res.json({ history });
});

// GET /api/auth/me
router.get('/me', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const user = await dbRepository.users.findById(req.user!.userId);
    if (!user) return res.status(404).json({ error: 'Not Found', detail: 'User profile not found' });
    const { password_hash: _, ...safeUser } = user;
    const profile = (await dbRepository.profiles.getByUserId(user.id)) || {};
    return res.json({ ...safeUser, profile });
  } catch (err: any) {
    if (err.statusCode === 503) {
      return res.status(503).json({ error: 'Service Unavailable', detail: err.message });
    }
    return res.status(500).json({ error: 'Internal Error', detail: err.message });
  }
});

// POST /api/auth/logout
router.post('/logout', (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    if (req.body?.revoke_token === true || req.query?.revoke === 'true') {
      revokeToken(token);
    }
  }
  logAudit(null, 'LOGOUT', 'users', null, { ip: req.ip });
  res.json({ message: 'Logged out successfully', status: 'LOGGED_OUT' });
});

// POST /api/auth/forgot-password
router.post('/forgot-password', authRateLimiter, async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Bad Request', detail: 'Email address is required' });
    }
    const cleanEmail = String(email).toLowerCase().trim();
    const user = await dbRepository.users.findByEmail(cleanEmail);
    const refId = `PWD-RESET-${Date.now()}`;
    if (user) {
      logAudit(user.id, 'FORGOT_PASSWORD_REQUEST', 'users', String(user.id), { referenceId: refId });
    }
    return res.json({
      status: 'OTP_DISPATCHED_SANDBOX',
      is_sandbox: true,
      sandbox_otp_hint: '849201',
      referenceId: refId,
      message: 'If the email exists, a simulated password reset OTP (849201 in Test Sandbox) has been dispatched.'
    });
  } catch (err: any) {
    return res.status(500).json({ error: 'Internal Error', detail: err.message });
  }
});

// POST /api/auth/reset-password
router.post('/reset-password', authRateLimiter, async (req: Request, res: Response) => {
  try {
    const { email, otp, new_password } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Bad Request', detail: 'Email is required' });
    }

    if (new_password) {
      if (!otp || (otp !== '849201' && otp !== '123456')) {
        return res.status(400).json({
          error: 'Invalid OTP',
          detail: 'Invalid or expired sandbox reset OTP. Use 849201 for sandbox verification.'
        });
      }
      if (String(new_password).length < 8) {
        return res.status(400).json({
          error: 'Validation Error',
          detail: 'New password must be at least 8 characters long.'
        });
      }
      const user = await dbRepository.users.findByEmail(String(email).toLowerCase().trim());
      if (!user) {
        return res.status(404).json({ error: 'Not Found', detail: 'Account not found for this email' });
      }
      const hashed = await hashPassword(String(new_password));
      await dbRepository.users.updatePassword(user.id, hashed);
      logAudit(user.id, 'RESET_PASSWORD_SUCCESS', 'users', String(user.id), { mode: 'sandbox_otp' });

      return res.json({
        status: 'PASSWORD_UPDATED',
        message: 'Password has been reset successfully. You may now sign in with your new credentials.',
        referenceId: `PWD-RESET-${Date.now()}`
      });
    }

    return res.json({
      message: 'If the email exists, a simulated password reset OTP has been dispatched.',
      sandbox_otp_hint: '849201',
      referenceId: `PWD-RESET-${Date.now()}`
    });
  } catch (err: any) {
    return res.status(500).json({ error: 'Internal Error', detail: err.message });
  }
});

// POST /api/auth/verify-otp (Clearly labeled Development / Test OTP verification)
router.post('/verify-otp', authRateLimiter, (req: Request, res: Response) => {
  const { identifier, otp } = req.body;
  if (!otp || String(otp).length < 4) {
    return res.status(400).json({ error: 'Bad Request', detail: 'Valid 6-digit OTP is required' });
  }
  const isValidTestOtp = otp === '123456' || otp === '849201';
  if (!isValidTestOtp) {
    return res.status(400).json({
      error: 'OTP Verification Failed',
      detail: 'Invalid test OTP code. Use 123456 or 849201 in Development Sandbox.'
    });
  }
  return res.json({
    status: 'SANDBOX_OTP_VERIFIED',
    is_sandbox: true,
    is_simulated: true,
    verified: true,
    identifier: identifier || 'sandbox-user',
    disclaimer: 'DEVELOPMENT SANDBOX OTP: For testing only. Not connected to live telecom SMS gateway.'
  });
});

export default router;
