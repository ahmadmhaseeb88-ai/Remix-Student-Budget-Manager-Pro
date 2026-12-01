import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import {
  db,
  User,
  Transaction,
  Budget,
  SavingsGoal,
  BillReminder,
  SemesterPlan,
  Receipt,
  SubscriptionRecord,
  SmsLog,
  FamilyGroup,
  FamilyMember,
  FamilyTransaction,
  FamilySharedGoal,
} from './db.js';
import {
  AuthenticatedRequest,
  requireAuth,
  requireAdmin,
  generateToken,
  setSessionCookie,
  clearSessionCookie,
  extractAuthToken,
  revokeTokenJti,
  getSigningSecret,
} from './authMiddleware.js';
import jwt from 'jsonwebtoken';
import { analyzeStudentFinances, parseVoiceExpense, parseReceiptOCR, parseSmsExpense, chatFinancialAdvisor } from './gemini.js';

export const apiRouter = Router();

// ==========================================
// GOOGLE OAUTH 2.0 HELPERS & CALLBACK
// ==========================================

function getAppBaseUrl(req: Request): string {
  const envAppUrl = process.env.APP_URL?.trim();
  if (envAppUrl) {
    return envAppUrl.replace(/\/+$/, '');
  }
  const envVercelUrl = process.env.VERCEL_URL?.trim();
  if (envVercelUrl) {
    const withProto = envVercelUrl.startsWith('http') ? envVercelUrl : `https://${envVercelUrl}`;
    return withProto.replace(/\/+$/, '');
  }
  const proto =
    (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim() ||
    req.protocol ||
    'http';
  const host = (req.headers['x-forwarded-host'] as string) || req.get('host') || 'localhost:3000';
  return `${proto}://${host}`.replace(/\/+$/, '');
}

function getGoogleRedirectUri(req: Request): string {
  return `${getAppBaseUrl(req)}/auth/google/callback`;
}

function createSignedOAuthState(redirectUri: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      nonce: crypto.randomBytes(16).toString('hex'),
      exp: Date.now() + 10 * 60 * 1000,
      redirectUri,
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', getSigningSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySignedOAuthState(state: string): { redirectUri: string } | null {
  try {
    const parts = state.split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const expectedSig = crypto.createHmac('sha256', getSigningSecret()).update(payload).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'));
    if (!decoded.exp || decoded.exp < Date.now() || typeof decoded.redirectUri !== 'string') {
      return null;
    }
    return { redirectUri: decoded.redirectUri };
  } catch {
    return null;
  }
}

const pendingGoogleExchanges = new Map<
  string,
  { userId: string; isNewUser: boolean; expiresAt: number }
>();

function prunePendingExchanges() {
  const now = Date.now();
  for (const [k, v] of pendingGoogleExchanges.entries()) {
    if (v.expiresAt <= now) pendingGoogleExchanges.delete(k);
  }
}

function sanitizeUser(user: User) {
  const { password_hash: _, sms_webhook_token: _tok, ...safe } = user;
  return safe;
}

function maskEmail(email: string): string {
  const parts = String(email || '').split('@');
  if (parts.length !== 2) return '***';
  const [local, domain] = parts;
  if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
  return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`;
}

function maskPhone(phone?: string): string {
  const clean = String(phone || '').trim();
  if (!clean || clean.length < 6) return '***';
  return `${clean.slice(0, 4)}***${clean.slice(-3)}`;
}

export async function googleOAuthCallbackHandler(req: Request, res: Response) {
  const sendPopupResult = (payload: Record<string, any>) => {
    const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
    return res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8').send(`<!doctype html>
<html>
  <head><title>Google Sign-In - PaisaTrack AI</title></head>
  <body style="font-family: system-ui, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: #f8fafc; color: #0f172a;">
    <div style="text-align: center; padding: 24px; background: white; border-radius: 16px; border: 1px solid #e2e8f0; max-width: 360px;">
      <p style="font-weight: 700; margin: 0 0 8px;">${payload.type === 'GOOGLE_OAUTH_SUCCESS' ? 'Google Sign-In Verified' : 'Sign-In Notice'}</p>
      <p style="font-size: 13px; color: #475569; margin: 0;">Completing secure sign-in... You may close this window if it does not close automatically.</p>
    </div>
    <script>
      (function() {
        var msg = ${safeJson};
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(msg, '*');
          setTimeout(function() { window.close(); }, 150);
        } else {
          window.location.href = '/';
        }
      })();
    </script>
  </body>
</html>`);
  };

  const oauthError = req.query.error as string | undefined;
  if (oauthError) {
    return sendPopupResult({
      type: 'GOOGLE_OAUTH_ERROR',
      error: oauthError === 'access_denied' ? 'Google sign-in was cancelled.' : `Google sign-in error: ${oauthError}`,
    });
  }

  const code = req.query.code as string | undefined;
  const state = req.query.state as string | undefined;

  if (!code || !state) {
    return sendPopupResult({ type: 'GOOGLE_OAUTH_ERROR', error: 'Missing Google authorization code or state.' });
  }

  const verifiedState = verifySignedOAuthState(state);
  if (!verifiedState) {
    return sendPopupResult({ type: 'GOOGLE_OAUTH_ERROR', error: 'Security check failed (expired or invalid OAuth state).' });
  }

  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return sendPopupResult({ type: 'GOOGLE_OAUTH_ERROR', error: 'Google OAuth credentials are not configured on the server.' });
  }

  try {
    const tokenParams = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: verifiedState.redirectUri,
      grant_type: 'authorization_code',
    });

    const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenParams.toString(),
    });
    const tokenJson: any = await tokenResp.json();
    if (!tokenResp.ok || !tokenJson.access_token) {
      return sendPopupResult({
        type: 'GOOGLE_OAUTH_ERROR',
        error: tokenJson.error_description || 'Failed to verify Google login token.',
      });
    }

    const userInfoResp = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    const profile: any = await userInfoResp.json();
    if (!userInfoResp.ok || !profile.email || profile.email_verified !== true) {
      return sendPopupResult({
        type: 'GOOGLE_OAUTH_ERROR',
        error: 'Your Google account email must be verified to sign in.',
      });
    }

    const normalizedEmail = String(profile.email).trim().toLowerCase();
    let user = db.findUserByEmail(normalizedEmail);
    let isNewUser = false;

    if (user) {
      // Preserve existing account & all records while linking verified Google identity
      user =
        db.updateUser(user.id, {
          name: user.name || String(profile.name || normalizedEmail.split('@')[0]).trim(),
          google_sub: profile.sub,
          avatar_url: profile.picture || user.avatar_url,
          email_verified: true,
          auth_provider: user.password_hash ? 'hybrid' : 'google',
          last_active_at: new Date().toISOString(),
        }) || user;
    } else {
      isNewUser = true;
      const newUser: User = {
        id: `usr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
        name: String(profile.name || normalizedEmail.split('@')[0]).trim().slice(0, 80),
        email: normalizedEmail,
        password_hash: '',
        university: 'Personal & Business',
        semester: 'Active',
        currency: 'PKR',
        monthly_budget: 35000,
        role: 'student',
        plan: 'free',
        auth_provider: 'google',
        email_verified: true,
        google_sub: profile.sub,
        avatar_url: profile.picture,
        sms_webhook_token: `sms_${crypto.randomBytes(12).toString('hex')}`,
        token_version: 1,
        last_active_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      };
      user = db.createUser(newUser);
      db.createBudget({
        id: `bg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        user_id: newUser.id,
        category: 'Overall',
        period: 'monthly',
        amount: newUser.monthly_budget,
        threshold_percent: 85,
        is_active: true,
        created_at: new Date().toISOString(),
      });
    }

    prunePendingExchanges();
    const exchangeCode = crypto.randomBytes(24).toString('hex');
    pendingGoogleExchanges.set(exchangeCode, {
      userId: user.id,
      isNewUser,
      expiresAt: Date.now() + 60 * 1000,
    });

    const sessionToken = generateToken(user);
    setSessionCookie(req, res, sessionToken);

    return sendPopupResult({
      type: 'GOOGLE_OAUTH_SUCCESS',
      code: exchangeCode,
    });
  } catch (err: any) {
    console.error('Google OAuth callback error:', err?.message || err);
    return sendPopupResult({
      type: 'GOOGLE_OAUTH_ERROR',
      error: 'Unable to complete Google sign-in right now. Please try again.',
    });
  }
}

// ==========================================
// 1. AUTHENTICATION & PROFILE ROUTES
// ==========================================

apiRouter.get('/auth/google/status', (req, res) => {
  const configured = Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim());
  return res.json({
    configured,
    callbackUrl: getGoogleRedirectUri(req),
  });
});

apiRouter.get('/auth/google/url', (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const redirectUri = getGoogleRedirectUri(req);

  if (!clientId || !clientSecret) {
    return res.status(503).json({
      error: 'Google OAuth Sign-In requires GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in server environment secrets.',
      code: 'GOOGLE_OAUTH_NOT_CONFIGURED',
      callbackUrl: redirectUri,
    });
  }

  const state = createSignedOAuthState(redirectUri);
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
    access_type: 'online',
  });

  return res.json({
    url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    callbackUrl: redirectUri,
  });
});

apiRouter.get(['/auth/google/callback', '/auth/google/callback/'], googleOAuthCallbackHandler);

apiRouter.post('/auth/google/exchange', (req, res) => {
  const { code } = req.body || {};
  if (!code || typeof code !== 'string') {
    return res.status(400).json({ error: 'Missing Google exchange code.' });
  }
  prunePendingExchanges();
  const pending = pendingGoogleExchanges.get(code);
  if (!pending || pending.expiresAt <= Date.now()) {
    return res.status(401).json({ error: 'Google sign-in code expired or already used. Please try again.' });
  }
  pendingGoogleExchanges.delete(code);

  const user = db.findUserById(pending.userId);
  if (!user) {
    return res.status(401).json({ error: 'Account not found.' });
  }

  db.touchUserActivity(user.id);
  const token = generateToken(user);
  setSessionCookie(req, res, token);

  return res.json({
    token,
    user: sanitizeUser(user),
    isNewUser: pending.isNewUser,
    message: pending.isNewUser
      ? `Welcome to PaisaTrack AI, ${user.name}! Your private account is ready.`
      : `Signed in securely with Google as ${user.email}.`,
  });
});

// Register
apiRouter.post('/auth/register', (req, res) => {
  const {
    name,
    email,
    password,
    confirm_password,
    student_id,
    university,
    semester,
    currency,
    monthly_budget,
    financial_goals,
  } = req.body;

  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email, and password are required.' });
  }

  const cleanName = String(name).trim();
  if (cleanName.length < 2 || cleanName.length > 80) {
    return res.status(400).json({ error: 'Full name must be between 2 and 80 characters.' });
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(normalizedEmail) || normalizedEmail.length > 150) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  if (String(password).length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
  }

  if (confirm_password && password !== confirm_password) {
    return res.status(400).json({ error: 'Passwords do not match.' });
  }

  const existing = db.findUserByEmail(normalizedEmail);
  if (existing) {
    return res.status(400).json({ error: 'An account with this email already exists.' });
  }

  const salt = bcrypt.genSaltSync(10);
  const password_hash = bcrypt.hashSync(password, salt);

  const newUser: User = {
    id: `usr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    name: cleanName,
    email: normalizedEmail,
    password_hash,
    student_id: student_id ? String(student_id).trim().slice(0, 40) : undefined,
    university: university ? String(university).trim().slice(0, 100) : 'Personal & Business',
    semester: semester ? String(semester).trim().slice(0, 50) : 'Active',
    currency: currency || 'PKR',
    monthly_budget: Number(monthly_budget) > 0 && Number(monthly_budget) < 1e10 ? Number(monthly_budget) : 35000,
    financial_goals: financial_goals ? String(financial_goals).trim().slice(0, 300) : undefined,
    role: 'student',
    plan: 'free',
    auth_provider: 'local',
    email_verified: false,
    sms_webhook_token: `sms_${crypto.randomBytes(12).toString('hex')}`,
    token_version: 1,
    last_active_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
  };

  db.createUser(newUser);

  // Initialize a default overall budget for the user
  db.createBudget({
    id: `bg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    user_id: newUser.id,
    category: 'Overall',
    period: 'monthly',
    amount: newUser.monthly_budget,
    threshold_percent: 85,
    is_active: true,
    created_at: new Date().toISOString(),
  });

  const token = generateToken(newUser);
  setSessionCookie(req, res, token);
  return res.status(201).json({ token, user: sanitizeUser(newUser), message: 'Registration successful!' });
});

// Login
apiRouter.post('/auth/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  const user = db.findUserByEmail(email);
  if (!user) {
    return res.status(401).json({ error: 'Invalid email address or password.' });
  }

  if (!user.password_hash) {
    return res.status(400).json({
      error: 'This account uses Google Sign-In. Please click "Continue with Google".',
    });
  }

  const valid = bcrypt.compareSync(password, user.password_hash);
  if (!valid) {
    return res.status(401).json({ error: 'Invalid email address or password.' });
  }

  db.touchUserActivity(user.id);
  const token = generateToken(user);
  setSessionCookie(req, res, token);
  return res.json({ token, user: sanitizeUser(user), message: 'Welcome back!' });
});

// Secure Logout (revokes current token JTI and clears HttpOnly cookie)
apiRouter.post('/auth/logout', (req, res) => {
  const { token } = extractAuthToken(req);
  if (token) {
    try {
      const decoded = jwt.verify(token, getSigningSecret()) as { jti?: string; exp?: number };
      revokeTokenJti(decoded.jti, decoded.exp);
    } catch {
      // Token may already be expired; still clear cookie cleanly
    }
  }
  clearSessionCookie(req, res);
  return res.json({ message: 'Signed out securely.' });
});

// Sign Out All Devices (increments token_version for user)
apiRouter.post('/auth/logout-all', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  db.bumpTokenVersion(req.user!.id);
  if (req.authSession?.jti) {
    revokeTokenJti(req.authSession.jti, req.authSession.exp);
  }
  clearSessionCookie(req, res);
  return res.json({ message: 'All active sessions on all devices have been signed out.' });
});

// Get current user profile & refresh in-memory token from HttpOnly session cookie
apiRouter.get('/auth/me', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const token = generateToken(req.user!);
  return res.json({
    user: sanitizeUser(req.user!),
    token,
    sessionExpiresAt: req.authSession?.exp ? new Date(req.authSession.exp * 1000).toISOString() : undefined,
  });
});

// Per-User Privacy & Data Isolation Summary
apiRouter.get('/auth/privacy', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;
  const scoped = db.scoped(user.id);
  const expiresAt = req.authSession?.exp ? new Date(req.authSession.exp * 1000).toISOString() : null;
  return res.json({
    user: sanitizeUser(user),
    isolation: scoped.getPrivacySummary(),
    session: {
      expiresAt,
      tokenVersion: user.token_version || 1,
      authMethod: user.auth_provider === 'google' ? 'google_oauth' : 'password',
    },
    securityArchitecture: {
      rlsIsolation: 'Strict Per-User ID (Row-Level Security)',
      adminAccess: 'Zero access to user ledgers, budgets, goals, receipts, or unmasked PII',
      sessionTransport: 'HttpOnly Secure Cookie + In-Memory Token + CSRF Protection',
    },
  });
});

// Update profile
apiRouter.put('/auth/profile', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { name, university, semester, currency, monthly_budget, student_id, financial_goals } = req.body;
  const updates: Partial<User> = {};

  if (name) {
    const cleanName = String(name).trim();
    if (cleanName.length < 2 || cleanName.length > 80) {
      return res.status(400).json({ error: 'Name must be between 2 and 80 characters.' });
    }
    updates.name = cleanName;
  }
  if (university) updates.university = String(university).trim().slice(0, 100);
  if (semester) updates.semester = String(semester).trim().slice(0, 50);
  if (currency) updates.currency = String(currency).trim().slice(0, 10);
  if (monthly_budget !== undefined) {
    const numBudget = Number(monthly_budget);
    if (!Number.isFinite(numBudget) || numBudget < 0 || numBudget > 1e10) {
      return res.status(400).json({ error: 'Monthly budget must be a valid positive number.' });
    }
    updates.monthly_budget = numBudget;
  }
  if (student_id !== undefined) updates.student_id = String(student_id).trim().slice(0, 40);
  if (financial_goals !== undefined) updates.financial_goals = String(financial_goals).trim().slice(0, 300);

  const updated = db.updateUser(req.user!.id, updates);
  if (!updated) {
    return res.status(404).json({ error: 'User not found' });
  }

  return res.json({ user: sanitizeUser(updated), message: 'Profile updated successfully.' });
});

// Change or set password
apiRouter.put('/auth/password', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { current_password, new_password, confirm_password } = req.body;
  const hasExistingPassword = Boolean(req.user!.password_hash);

  if (!new_password || (hasExistingPassword && !current_password)) {
    return res.status(400).json({
      error: hasExistingPassword
        ? 'Current password and new password are required.'
        : 'New password is required.',
    });
  }

  if (String(new_password).length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
  }

  if (confirm_password && new_password !== confirm_password) {
    return res.status(400).json({ error: 'New passwords do not match.' });
  }

  if (hasExistingPassword) {
    const valid = bcrypt.compareSync(current_password, req.user!.password_hash);
    if (!valid) {
      return res.status(400).json({ error: 'Incorrect current password.' });
    }
  }

  const salt = bcrypt.genSaltSync(10);
  const password_hash = bcrypt.hashSync(new_password, salt);
  const updated = db.updateUser(req.user!.id, {
    password_hash,
    auth_provider: req.user!.google_sub ? 'hybrid' : 'local',
  });
  db.bumpTokenVersion(req.user!.id);
  const freshUser = db.findUserById(req.user!.id) || updated!;
  const freshToken = generateToken(freshUser);
  setSessionCookie(req, res, freshToken);

  return res.json({
    token: freshToken,
    user: sanitizeUser(freshUser),
    message: 'Password updated and other sessions refreshed securely.',
  });
});

// Forgot password (creates expiring hashed reset record; never leaks token or account existence)
apiRouter.post('/auth/forgot-password', (req, res) => {
  const { email } = req.body;
  if (!email || !/^\S+@\S+\.\S+$/.test(String(email).trim())) {
    return res.status(400).json({ error: 'Please enter a valid account email address.' });
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const user = db.findUserByEmail(normalizedEmail);
  if (user && user.password_hash) {
    const rawResetCode = crypto.randomBytes(16).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawResetCode).digest('hex');
    db.createPasswordReset({
      id: `rst_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      user_id: user.id,
      email: normalizedEmail,
      token_hash: tokenHash,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      created_at: new Date().toISOString(),
    });
  }

  return res.json({
    message:
      'If a password-enabled account matches this Gmail address, recovery instructions have been recorded. Google Sign-In users can also sign in directly via "Continue with Google".',
  });
});

// Complete Password Reset with verified reset code
apiRouter.post('/auth/reset-password', (req, res) => {
  const { email, reset_code, new_password, confirm_password } = req.body || {};
  if (!email || !reset_code || !new_password) {
    return res.status(400).json({ error: 'Email, recovery code, and new password are required.' });
  }
  if (String(new_password).length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
  }
  if (confirm_password && new_password !== confirm_password) {
    return res.status(400).json({ error: 'Passwords do not match.' });
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const tokenHash = crypto.createHash('sha256').update(String(reset_code).trim()).digest('hex');
  const consumed = db.consumePasswordReset(normalizedEmail, tokenHash);
  if (!consumed) {
    return res.status(400).json({ error: 'Invalid or expired recovery code.' });
  }

  const salt = bcrypt.genSaltSync(10);
  const password_hash = bcrypt.hashSync(new_password, salt);
  db.updateUser(consumed.user_id, { password_hash });
  db.bumpTokenVersion(consumed.user_id);

  return res.json({ message: 'Password reset successfully. Please sign in with your new password.' });
});

// Delete account (supports password verification OR exact Gmail confirmation for Google OAuth accounts)
apiRouter.delete('/auth/account', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { password, confirm_email } = req.body || {};
  const user = req.user!;

  if (user.password_hash) {
    if (!password) {
      return res.status(400).json({ error: 'Please enter your password to confirm account deletion.' });
    }
    const valid = bcrypt.compareSync(password, user.password_hash);
    if (!valid) {
      return res.status(400).json({ error: 'Invalid password. Cannot delete account.' });
    }
  } else {
    if (!confirm_email || String(confirm_email).trim().toLowerCase() !== user.email.toLowerCase()) {
      return res.status(400).json({
        error: 'Please enter your exact Google email address to confirm permanent account deletion.',
      });
    }
  }

  if (req.authSession?.jti) {
    revokeTokenJti(req.authSession.jti, req.authSession.exp);
  }
  db.deleteUser(user.id);
  clearSessionCookie(req, res);
  return res.json({ message: 'Account and all associated records permanently removed.' });
});

// Helper for bounded finite positive currency amounts
function parseBoundedPositiveAmount(val: unknown, max = 1_000_000_000): number | null {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0 || num > max) return null;
  return Math.round(num * 100) / 100;
}

function parseBoundedNonNegativeAmount(val: unknown, max = 1_000_000_000): number | null {
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0 || num > max) return null;
  return Math.round(num * 100) / 100;
}

function cleanBoundedText(val: unknown, maxLen = 160): string {
  return String(val ?? '').trim().slice(0, maxLen);
}

// ==========================================
// 2. DASHBOARD SUMMARY ROUTE (RLS-SCOPED)
// ==========================================

apiRouter.get('/dashboard/summary', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const scoped = db.scoped(req.user!.id);
  const allTx = scoped.getTransactions();
  const budgets = scoped.getBudgets();
  const goals = scoped.getGoals();
  const bills = scoped.getBills();

  const monthParam = req.query.month as string;
  let targetYear: number;
  let targetMonth: number;

  if (monthParam && /^\d{4}-\d{2}$/.test(monthParam)) {
    const parts = monthParam.split('-');
    targetYear = parseInt(parts[0], 10);
    targetMonth = parseInt(parts[1], 10) - 1;
  } else {
    const now = new Date();
    targetYear = now.getFullYear();
    targetMonth = now.getMonth();
  }

  let totalAllTimeIncome = 0;
  let totalAllTimeExpense = 0;

  for (const t of allTx) {
    if (t.type === 'income') totalAllTimeIncome += t.amount;
    else if (t.type === 'expense') totalAllTimeExpense += t.amount;
  }

  const totalBalance = totalAllTimeIncome - totalAllTimeExpense;

  const monthPrefix = `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}`;
  const monthTx = allTx.filter((t) => {
    if (typeof t.date === 'string' && /^\d{4}-\d{2}/.test(t.date)) {
      return t.date.startsWith(monthPrefix);
    }
    const d = new Date(t.date);
    return d.getFullYear() === targetYear && d.getMonth() === targetMonth;
  });

  const monthIncome = monthTx
    .filter((t) => t.type === 'income')
    .reduce((acc, t) => acc + t.amount, 0);

  const monthExpense = monthTx
    .filter((t) => t.type === 'expense')
    .reduce((acc, t) => acc + t.amount, 0);

  const overallBudget = budgets.find((b) => b.category === 'Overall') || {
    amount: req.user!.monthly_budget || 30000,
    threshold_percent: 85,
  };

  const remainingBudget = Math.max(0, overallBudget.amount - monthExpense);
  const budgetUtilization = overallBudget.amount > 0 ? Math.round((monthExpense / overallBudget.amount) * 100) : 0;

  const totalSavingsTarget = goals.reduce((acc, g) => acc + g.target_amount, 0);
  const totalSavedSoFar = goals.reduce((acc, g) => acc + g.current_amount, 0);
  const savingsProgressPercent = totalSavingsTarget > 0 ? Math.round((totalSavedSoFar / totalSavingsTarget) * 100) : 0;

  const categoryMap: Record<string, number> = {};
  for (const t of monthTx.filter((x) => x.type === 'expense')) {
    categoryMap[t.category] = (categoryMap[t.category] || 0) + t.amount;
  }

  const categoryBreakdown = Object.entries(categoryMap)
    .map(([category, amount]) => ({
      category,
      amount,
      percentage: monthExpense > 0 ? Math.round((amount / monthExpense) * 100) : 0,
    }))
    .sort((a, b) => b.amount - a.amount);

  const daysInMonth = new Date(targetYear, targetMonth + 1, 0).getDate();
  const dailySpending: Array<{ day: number; expense: number; income: number }> = [];

  for (let d = 1; d <= daysInMonth; d++) {
    const dayStr = `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const dayTransactions = monthTx.filter((t) => t.date === dayStr);
    const dayExpense = dayTransactions
      .filter((t) => t.type === 'expense')
      .reduce((acc, t) => acc + t.amount, 0);
    const dayIncome = dayTransactions
      .filter((t) => t.type === 'income')
      .reduce((acc, t) => acc + t.amount, 0);

    dailySpending.push({ day: d, expense: dayExpense, income: dayIncome });
  }

  const upcomingBills = bills
    .filter((b) => !b.is_paid)
    .sort((a, b) => new Date(a.due_date).getTime() - new Date(b.due_date).getTime())
    .slice(0, 4);

  return res.json({
    currency: req.user!.currency || 'PKR',
    totalBalance,
    monthIncome,
    monthExpense,
    monthlyBudget: overallBudget.amount,
    remainingBudget,
    budgetUtilization,
    budgetThreshold: overallBudget.threshold_percent,
    totalSavedSoFar,
    totalSavingsTarget,
    savingsProgressPercent,
    categoryBreakdown,
    dailySpending,
    recentTransactions: allTx.slice(0, 6),
    upcomingBills,
    activeGoalsCount: goals.filter((g) => g.status === 'active').length,
    plan: req.user!.plan,
  });
});

// ==========================================
// 3. TRANSACTIONS CRUD & IMPORT/EXPORT (RLS-SCOPED)
// ==========================================

apiRouter.get('/transactions', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const scoped = db.scoped(req.user!.id);
  let items = scoped.getTransactions();

  const { type, category, startDate, endDate, search, payment_method, sort, page = '1', limit = '15' } = req.query;

  if (type && typeof type === 'string' && type !== 'all') {
    items = items.filter((t) => t.type === type);
  }

  if (category && typeof category === 'string' && category !== 'all') {
    items = items.filter((t) => t.category.toLowerCase() === category.toLowerCase());
  }

  if (payment_method && typeof payment_method === 'string' && payment_method !== 'all') {
    items = items.filter((t) => t.payment_method === payment_method);
  }

  if (startDate && typeof startDate === 'string') {
    items = items.filter((t) => t.date >= startDate);
  }

  if (endDate && typeof endDate === 'string') {
    items = items.filter((t) => t.date <= endDate);
  }

  if (search && typeof search === 'string') {
    const q = search.trim().slice(0, 100).toLowerCase();
    items = items.filter(
      (t) =>
        t.description.toLowerCase().includes(q) ||
        t.category.toLowerCase().includes(q) ||
        (t.merchant && t.merchant.toLowerCase().includes(q))
    );
  }

  if (sort === 'amount_desc') {
    items.sort((a, b) => b.amount - a.amount);
  } else if (sort === 'amount_asc') {
    items.sort((a, b) => a.amount - b.amount);
  } else if (sort === 'date_asc') {
    items.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  } else {
    items.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }

  const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
  const pageLimit = Math.min(1000, Math.max(1, parseInt(String(limit), 10) || 15));
  const total = items.length;
  const totalPages = Math.ceil(total / pageLimit);
  const paginated = items.slice((pageNum - 1) * pageLimit, pageNum * pageLimit);

  return res.json({
    data: paginated,
    pagination: {
      total,
      page: pageNum,
      limit: pageLimit,
      totalPages,
    },
  });
});

apiRouter.post('/transactions', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { type, amount, category, description, date, payment_method, merchant, tags, receipt_id } = req.body;

  if (!type || amount === undefined || !category || !description) {
    return res.status(400).json({ error: 'Type, amount, category, and description are required.' });
  }

  const parsedAmount = parseBoundedPositiveAmount(amount);
  if (parsedAmount === null) {
    return res.status(400).json({ error: 'Amount must be a positive number under 1,000,000,000.' });
  }

  const cleanCategory = cleanBoundedText(category, 60);
  const cleanDescription = cleanBoundedText(description, 240);
  if (!cleanCategory || !cleanDescription) {
    return res.status(400).json({ error: 'Category and description cannot be empty.' });
  }

  const scoped = db.scoped(req.user!.id);
  const newTx: Transaction = {
    id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    user_id: req.user!.id,
    type: type === 'income' ? 'income' : type === 'transfer' ? 'transfer' : 'expense',
    amount: parsedAmount,
    category: cleanCategory,
    description: cleanDescription,
    date: date ? cleanBoundedText(date, 20) : new Date().toISOString().split('T')[0],
    payment_method: payment_method ? (cleanBoundedText(payment_method, 40) as any) : 'Cash',
    merchant: merchant ? cleanBoundedText(merchant, 100) : undefined,
    tags: Array.isArray(tags)
      ? tags.slice(0, 12).map((s) => cleanBoundedText(s, 30)).filter(Boolean)
      : typeof tags === 'string'
      ? tags.split(',').slice(0, 12).map((s) => cleanBoundedText(s, 30)).filter(Boolean)
      : undefined,
    receipt_id: receipt_id ? cleanBoundedText(receipt_id, 80) : undefined,
    created_at: new Date().toISOString(),
  };

  const created = scoped.createTransaction(newTx);
  return res.status(201).json({ data: created, message: 'Transaction recorded successfully.' });
});

apiRouter.put('/transactions/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { type, amount, category, description, date, payment_method, merchant, tags } = req.body;
  const scoped = db.scoped(req.user!.id);

  const existing = scoped.getTransactionById(id);
  if (!existing) {
    return res.status(404).json({ error: 'Transaction not found.' });
  }

  const updates: Partial<Transaction> = {};
  if (type === 'income' || type === 'expense' || type === 'transfer') updates.type = type;
  if (amount !== undefined) {
    const parsed = parseBoundedPositiveAmount(amount);
    if (parsed === null) {
      return res.status(400).json({ error: 'Amount must be a positive number under 1,000,000,000.' });
    }
    updates.amount = parsed;
  }
  if (category) updates.category = cleanBoundedText(category, 60);
  if (description) updates.description = cleanBoundedText(description, 240);
  if (date) updates.date = cleanBoundedText(date, 20);
  if (payment_method) updates.payment_method = cleanBoundedText(payment_method, 40) as any;
  if (merchant !== undefined) updates.merchant = cleanBoundedText(merchant, 100);
  if (tags !== undefined) {
    updates.tags = Array.isArray(tags)
      ? tags.slice(0, 12).map((s) => cleanBoundedText(s, 30)).filter(Boolean)
      : String(tags).split(',').slice(0, 12).map((s) => cleanBoundedText(s, 30)).filter(Boolean);
  }

  const updated = scoped.updateTransaction(id, updates);
  return res.json({ data: updated, message: 'Transaction updated successfully.' });
});

apiRouter.delete('/transactions/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const deleted = db.scoped(req.user!.id).deleteTransaction(id);
  if (!deleted) {
    return res.status(404).json({ error: 'Transaction not found or access denied.' });
  }
  return res.json({ message: 'Transaction deleted.' });
});

apiRouter.post('/transactions/import-csv', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { rows } = req.body;
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ error: 'Please provide an array of transaction rows.' });
  }
  if (rows.length > 500) {
    return res.status(400).json({ error: 'Maximum 500 rows can be imported per batch.' });
  }

  const scoped = db.scoped(req.user!.id);
  let importedCount = 0;
  for (const row of rows) {
    if (row.amount !== undefined && row.category && row.description) {
      const parsedAmount = parseBoundedPositiveAmount(Math.abs(Number(row.amount)));
      const cleanCategory = cleanBoundedText(row.category, 60);
      const cleanDesc = cleanBoundedText(row.description, 240);
      if (parsedAmount !== null && cleanCategory && cleanDesc) {
        scoped.createTransaction({
          id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          user_id: req.user!.id,
          type: row.type === 'income' ? 'income' : 'expense',
          amount: parsedAmount,
          category: cleanCategory,
          description: cleanDesc,
          date: row.date ? cleanBoundedText(row.date, 20) : new Date().toISOString().split('T')[0],
          payment_method: row.payment_method ? cleanBoundedText(row.payment_method, 40) as any : 'Cash',
          merchant: row.merchant ? cleanBoundedText(row.merchant, 100) : undefined,
          created_at: new Date().toISOString(),
        });
        importedCount++;
      }
    }
  }

  return res.json({ count: importedCount, message: `Successfully imported ${importedCount} transactions.` });
});

apiRouter.get('/transactions/export-csv', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const items = db.scoped(req.user!.id).getTransactions();
  const headers = ['ID', 'Date', 'Type', 'Amount', 'Currency', 'Category', 'Description', 'Payment Method', 'Merchant'];
  const rows = items.map((t) => [
    t.id,
    t.date,
    t.type,
    t.amount.toFixed(2),
    req.user!.currency || 'PKR',
    `"${t.category.replace(/"/g, '""')}"`,
    `"${t.description.replace(/"/g, '""')}"`,
    t.payment_method,
    `"${(t.merchant || '').replace(/"/g, '""')}"`,
  ]);

  const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="paisatrack_transactions_${new Date().toISOString().split('T')[0]}.csv"`);
  return res.send(csvContent);
});

// ==========================================
// 4. SMART BUDGET MANAGEMENT (RLS-SCOPED)
// ==========================================

apiRouter.get('/budgets', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const scoped = db.scoped(req.user!.id);
  const budgets = scoped.getBudgets();
  const now = new Date();
  const currentMonth = now.getMonth();
  const currentYear = now.getFullYear();

  const currentMonthPrefix = `${currentYear}-${String(currentMonth + 1).padStart(2, '0')}`;
  const monthExpenses = scoped
    .getTransactions()
    .filter((t) => {
      if (t.type !== 'expense') return false;
      if (typeof t.date === 'string' && /^\d{4}-\d{2}/.test(t.date)) {
        return t.date.startsWith(currentMonthPrefix);
      }
      const d = new Date(t.date);
      return d.getMonth() === currentMonth && d.getFullYear() === currentYear;
    });

  const enriched = budgets.map((b) => {
    let spent = 0;
    if (b.category === 'Overall') {
      spent = monthExpenses.reduce((acc, t) => acc + t.amount, 0);
    } else {
      spent = monthExpenses
        .filter((t) => t.category.toLowerCase() === b.category.toLowerCase())
        .reduce((acc, t) => acc + t.amount, 0);
    }

    const percentage = b.amount > 0 ? Math.round((spent / b.amount) * 100) : 0;
    const isExceeded = spent > b.amount;
    const isWarning = percentage >= b.threshold_percent && !isExceeded;

    return {
      ...b,
      spent,
      remaining: Math.max(0, b.amount - spent),
      percentage,
      isExceeded,
      isWarning,
    };
  });

  return res.json({ data: enriched });
});

apiRouter.post('/budgets', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { category, period, amount, threshold_percent } = req.body;
  if (!category || amount === undefined) {
    return res.status(400).json({ error: 'Category and amount are required.' });
  }

  const parsedAmount = parseBoundedPositiveAmount(amount);
  if (parsedAmount === null) {
    return res.status(400).json({ error: 'Budget amount must be greater than zero and under 1,000,000,000.' });
  }

  const cleanCat = cleanBoundedText(category, 60);
  if (!cleanCat) {
    return res.status(400).json({ error: 'Category is required.' });
  }

  const thresholdRaw = Number(threshold_percent);
  const threshold = Number.isFinite(thresholdRaw) ? Math.min(100, Math.max(10, thresholdRaw)) : 80;

  const budget: Budget = {
    id: `bg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    user_id: req.user!.id,
    category: cleanCat,
    period: period === 'weekly' || period === 'semester' || period === 'custom' ? period : 'monthly',
    amount: parsedAmount,
    threshold_percent: threshold,
    is_active: true,
    created_at: new Date().toISOString(),
  };

  const created = db.scoped(req.user!.id).createBudget(budget);
  return res.status(201).json({ data: created, message: 'Budget limit configured.' });
});

apiRouter.put('/budgets/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { amount, threshold_percent, is_active } = req.body;

  const updates: Partial<Budget> = {};
  if (amount !== undefined) {
    const parsed = parseBoundedPositiveAmount(amount);
    if (parsed === null) {
      return res.status(400).json({ error: 'Amount must be positive and under 1,000,000,000.' });
    }
    updates.amount = parsed;
  }
  if (threshold_percent !== undefined) {
    const tNum = Number(threshold_percent);
    if (Number.isFinite(tNum)) updates.threshold_percent = Math.min(100, Math.max(10, tNum));
  }
  if (is_active !== undefined) updates.is_active = Boolean(is_active);

  const updated = db.scoped(req.user!.id).updateBudget(id, updates);
  if (!updated) {
    return res.status(404).json({ error: 'Budget not found.' });
  }

  return res.json({ data: updated, message: 'Budget updated successfully.' });
});

apiRouter.delete('/budgets/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const deleted = db.scoped(req.user!.id).deleteBudget(id);
  if (!deleted) {
    return res.status(404).json({ error: 'Budget not found.' });
  }
  return res.json({ message: 'Budget limit removed.' });
});

// ==========================================
// 5. SAVINGS GOAL STUDIO (RLS-SCOPED)
// ==========================================

apiRouter.get('/goals', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const goals = db.scoped(req.user!.id).getGoals();
  const now = new Date();

  const enriched = goals.map((g) => {
    const percentage = g.target_amount > 0 ? Math.min(100, Math.round((g.current_amount / g.target_amount) * 100)) : 0;
    const remaining = Math.max(0, g.target_amount - g.current_amount);

    const targetDate = new Date(g.target_date);
    const diffDays = Math.max(1, Math.ceil((targetDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));
    const diffWeeks = Math.max(1, Math.ceil(diffDays / 7));
    const diffMonths = Math.max(1, Math.ceil(diffDays / 30));

    const suggestedWeeklySavings = remaining > 0 ? Math.round(remaining / diffWeeks) : 0;
    const suggestedMonthlySavings = remaining > 0 ? Math.round(remaining / diffMonths) : 0;
    const isOverdue = targetDate.getTime() < now.getTime() && g.current_amount < g.target_amount;

    return {
      ...g,
      percentage,
      remaining,
      daysRemaining: diffDays,
      suggestedWeeklySavings,
      suggestedMonthlySavings,
      isOverdue,
    };
  });

  return res.json({ data: enriched });
});

apiRouter.post('/goals', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { title, target_amount, current_amount, target_date, priority, notes } = req.body;

  if (!title || target_amount === undefined || !target_date) {
    return res.status(400).json({ error: 'Title, target amount, and target date are required.' });
  }

  const parsedTarget = parseBoundedPositiveAmount(target_amount);
  if (parsedTarget === null) {
    return res.status(400).json({ error: 'Target amount must be a positive number.' });
  }

  const parsedCurrent = current_amount !== undefined ? parseBoundedNonNegativeAmount(current_amount) : 0;
  if (parsedCurrent === null) {
    return res.status(400).json({ error: 'Current amount cannot be negative.' });
  }

  const cleanTitle = cleanBoundedText(title, 120);
  if (!cleanTitle) {
    return res.status(400).json({ error: 'Goal title cannot be empty.' });
  }

  const newGoal: SavingsGoal = {
    id: `gl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    user_id: req.user!.id,
    title: cleanTitle,
    target_amount: parsedTarget,
    current_amount: parsedCurrent,
    target_date: cleanBoundedText(target_date, 20),
    priority: priority === 'high' || priority === 'low' ? priority : 'medium',
    notes: notes ? cleanBoundedText(notes, 300) : undefined,
    status: parsedCurrent >= parsedTarget ? 'completed' : 'active',
    created_at: new Date().toISOString(),
  };

  const created = db.scoped(req.user!.id).createGoal(newGoal);
  return res.status(201).json({ data: created, message: 'Savings goal created!' });
});

apiRouter.put('/goals/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { title, target_amount, current_amount, target_date, priority, notes, status } = req.body;

  const updates: Partial<SavingsGoal> = {};
  if (title) updates.title = cleanBoundedText(title, 120);
  if (target_amount !== undefined) {
    const parsedTarget = parseBoundedPositiveAmount(target_amount);
    if (parsedTarget === null) return res.status(400).json({ error: 'Target amount must be positive.' });
    updates.target_amount = parsedTarget;
  }
  if (current_amount !== undefined) {
    const parsedCurrent = parseBoundedNonNegativeAmount(current_amount);
    if (parsedCurrent === null) return res.status(400).json({ error: 'Current amount cannot be negative.' });
    updates.current_amount = parsedCurrent;
  }
  if (target_date) updates.target_date = cleanBoundedText(target_date, 20);
  if (priority === 'high' || priority === 'medium' || priority === 'low') updates.priority = priority;
  if (notes !== undefined) updates.notes = cleanBoundedText(notes, 300);
  if (status === 'active' || status === 'completed' || status === 'paused') updates.status = status;

  const updated = db.scoped(req.user!.id).updateGoal(id, updates);
  if (!updated) {
    return res.status(404).json({ error: 'Goal not found.' });
  }

  return res.json({ data: updated, message: 'Goal updated successfully.' });
});

apiRouter.post('/goals/:id/deposit', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { amount, deduct_from_balance } = req.body;

  const parsedAmount = parseBoundedPositiveAmount(amount);
  if (parsedAmount === null) {
    return res.status(400).json({ error: 'Deposit amount must be a positive number.' });
  }

  const scoped = db.scoped(req.user!.id);
  const goal = scoped.getGoals().find((g) => g.id === id);
  if (!goal) {
    return res.status(404).json({ error: 'Savings goal not found.' });
  }

  const newCurrent = goal.current_amount + parsedAmount;
  const newStatus = newCurrent >= goal.target_amount ? 'completed' : goal.status;

  const updated = scoped.updateGoal(id, {
    current_amount: newCurrent,
    status: newStatus,
  });

  if (deduct_from_balance) {
    scoped.createTransaction({
      id: `tx_${Date.now()}`,
      user_id: req.user!.id,
      type: 'expense',
      amount: parsedAmount,
      category: 'Other',
      description: `Savings Goal Deposit: ${goal.title}`,
      date: new Date().toISOString().split('T')[0],
      payment_method: 'Cash',
      created_at: new Date().toISOString(),
    });
  }

  return res.json({
    data: updated,
    isCompleted: newCurrent >= goal.target_amount,
    message: newCurrent >= goal.target_amount ? `🎉 Congratulations! You reached your goal "${goal.title}"!` : `Added deposit of ${parsedAmount} to ${goal.title}.`,
  });
});

apiRouter.delete('/goals/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const deleted = db.scoped(req.user!.id).deleteGoal(id);
  if (!deleted) {
    return res.status(404).json({ error: 'Goal not found.' });
  }
  return res.json({ message: 'Savings goal removed.' });
});

// ==========================================
// 6. BILLS & PAYMENT REMINDERS (RLS-SCOPED)
// ==========================================

apiRouter.get('/bills', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const bills = db.scoped(req.user!.id).getBills();
  return res.json({ data: bills });
});

apiRouter.post('/bills', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { title, amount, category, due_date, recurring_frequency, reminder_days_before } = req.body;
  if (!title || amount === undefined || !due_date) {
    return res.status(400).json({ error: 'Title, amount, and due date are required.' });
  }

  const parsedAmount = parseBoundedPositiveAmount(amount);
  if (parsedAmount === null) {
    return res.status(400).json({ error: 'Bill amount must be positive.' });
  }

  const cleanTitle = cleanBoundedText(title, 120);
  if (!cleanTitle) {
    return res.status(400).json({ error: 'Bill title cannot be empty.' });
  }

  const newBill: BillReminder = {
    id: `bl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    user_id: req.user!.id,
    title: cleanTitle,
    amount: parsedAmount,
    category: category ? cleanBoundedText(category, 60) : 'Bills',
    due_date: cleanBoundedText(due_date, 20),
    recurring_frequency: ['none', 'monthly', 'semester', 'annual'].includes(recurring_frequency) ? recurring_frequency : 'none',
    is_paid: false,
    reminder_days_before: Math.min(30, Math.max(0, Number(reminder_days_before) || 3)),
    created_at: new Date().toISOString(),
  };

  const created = db.scoped(req.user!.id).createBill(newBill);
  return res.status(201).json({ data: created, message: 'Bill reminder created.' });
});

apiRouter.put('/bills/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { title, amount, category, due_date, recurring_frequency, is_paid } = req.body;

  const updates: Partial<BillReminder> = {};
  if (title) updates.title = cleanBoundedText(title, 120);
  if (amount !== undefined) {
    const parsedAmount = parseBoundedPositiveAmount(amount);
    if (parsedAmount === null) return res.status(400).json({ error: 'Bill amount must be positive.' });
    updates.amount = parsedAmount;
  }
  if (category) updates.category = cleanBoundedText(category, 60);
  if (due_date) updates.due_date = cleanBoundedText(due_date, 20);
  if (['none', 'monthly', 'semester', 'annual'].includes(recurring_frequency)) {
    updates.recurring_frequency = recurring_frequency;
  }
  if (is_paid !== undefined) updates.is_paid = Boolean(is_paid);

  const updated = db.scoped(req.user!.id).updateBill(id, updates);
  if (!updated) return res.status(404).json({ error: 'Bill not found.' });

  return res.json({ data: updated, message: 'Bill updated.' });
});

apiRouter.post('/bills/:id/pay', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { record_as_expense, payment_method } = req.body;
  const scoped = db.scoped(req.user!.id);

  const bill = scoped.getBills().find((b) => b.id === id);
  if (!bill) {
    return res.status(404).json({ error: 'Bill reminder not found.' });
  }

  const today = new Date().toISOString().split('T')[0];
  const updated = scoped.updateBill(id, {
    is_paid: true,
    last_paid_at: today,
  });

  if (record_as_expense) {
    scoped.createTransaction({
      id: `tx_${Date.now()}`,
      user_id: req.user!.id,
      type: 'expense',
      amount: bill.amount,
      category: bill.category,
      description: `Bill Payment: ${bill.title}`,
      date: today,
      payment_method: payment_method ? (cleanBoundedText(payment_method, 40) as any) : 'Cash',
      created_at: new Date().toISOString(),
    });
  }

  return res.json({ data: updated, message: `Bill "${bill.title}" marked as paid!` });
});

apiRouter.delete('/bills/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const deleted = db.scoped(req.user!.id).deleteBill(id);
  if (!deleted) return res.status(404).json({ error: 'Bill not found.' });
  return res.json({ message: 'Bill reminder removed.' });
});

// ==========================================
// 7. SEMESTER SURVIVAL PLANNER (RLS-SCOPED)
// ==========================================

apiRouter.get('/semester-plans', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const plans = db.scoped(req.user!.id).getSemesterPlans();

  const enriched = plans.map((p) => {
    const start = new Date(p.start_date);
    const end = new Date(p.end_date);
    const diffDays = Math.max(1, Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)));
    const totalWeeks = Math.max(1, Math.round(diffDays / 7));
    const totalMonths = Math.max(1, Math.round(diffDays / 30));

    const totalIncome = p.expected_monthly_allowance * totalMonths + p.scholarship_salary;
    const totalExpenses =
      p.tuition_exam_fee +
      p.hostel_rent +
      p.food_transport_est +
      p.books_materials +
      p.other_expenses;

    const surplusOrDeficit = totalIncome - totalExpenses;
    const weeklySpendingAllowance = totalWeeks > 0 ? Math.round((totalIncome - p.tuition_exam_fee - p.hostel_rent) / totalWeeks) : 0;
    const potentialSavings = Math.max(0, surplusOrDeficit);

    return {
      ...p,
      durationDays: diffDays,
      totalWeeks,
      totalMonths,
      totalIncome,
      totalExpenses,
      surplusOrDeficit,
      weeklySpendingAllowance,
      potentialSavings,
      burnRatePerDay: Math.round(totalExpenses / diffDays),
    };
  });

  return res.json({ data: enriched });
});

apiRouter.post('/semester-plans', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const {
    semester_name,
    start_date,
    end_date,
    expected_monthly_allowance,
    scholarship_salary,
    tuition_exam_fee,
    hostel_rent,
    food_transport_est,
    books_materials,
    other_expenses,
    notes,
  } = req.body;

  if (!semester_name || !start_date || !end_date) {
    return res.status(400).json({ error: 'Semester name, start date, and end date are required.' });
  }

  const nonNeg = (v: unknown) => Math.max(0, Math.min(1_000_000_000, Number(v) || 0));

  const newPlan: SemesterPlan = {
    id: `sp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    user_id: req.user!.id,
    semester_name: cleanBoundedText(semester_name, 100),
    start_date: cleanBoundedText(start_date, 20),
    end_date: cleanBoundedText(end_date, 20),
    expected_monthly_allowance: nonNeg(expected_monthly_allowance),
    scholarship_salary: nonNeg(scholarship_salary),
    tuition_exam_fee: nonNeg(tuition_exam_fee),
    hostel_rent: nonNeg(hostel_rent),
    food_transport_est: nonNeg(food_transport_est),
    books_materials: nonNeg(books_materials),
    other_expenses: nonNeg(other_expenses),
    notes: notes ? cleanBoundedText(notes, 400) : undefined,
    created_at: new Date().toISOString(),
  };

  const created = db.scoped(req.user!.id).saveSemesterPlan(newPlan);
  return res.status(201).json({ data: created, message: 'Semester Survival Plan saved!' });
});

apiRouter.put('/semester-plans/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const scoped = db.scoped(req.user!.id);
  const existing = scoped.getSemesterPlans().find((s) => s.id === id);
  if (!existing) return res.status(404).json({ error: 'Semester plan not found.' });

  const nonNeg = (v: unknown, fallback: number) =>
    v === undefined ? fallback : Math.max(0, Math.min(1_000_000_000, Number(v) || 0));

  const updatedPlan: SemesterPlan = {
    ...existing,
    semester_name: req.body.semester_name ? cleanBoundedText(req.body.semester_name, 100) : existing.semester_name,
    start_date: req.body.start_date ? cleanBoundedText(req.body.start_date, 20) : existing.start_date,
    end_date: req.body.end_date ? cleanBoundedText(req.body.end_date, 20) : existing.end_date,
    expected_monthly_allowance: nonNeg(req.body.expected_monthly_allowance, existing.expected_monthly_allowance),
    scholarship_salary: nonNeg(req.body.scholarship_salary, existing.scholarship_salary),
    tuition_exam_fee: nonNeg(req.body.tuition_exam_fee, existing.tuition_exam_fee),
    hostel_rent: nonNeg(req.body.hostel_rent, existing.hostel_rent),
    food_transport_est: nonNeg(req.body.food_transport_est, existing.food_transport_est),
    books_materials: nonNeg(req.body.books_materials, existing.books_materials),
    other_expenses: nonNeg(req.body.other_expenses, existing.other_expenses),
    notes: req.body.notes !== undefined ? cleanBoundedText(req.body.notes, 400) : existing.notes,
    id,
    user_id: req.user!.id,
  };

  scoped.saveSemesterPlan(updatedPlan);
  return res.json({ data: updatedPlan, message: 'Semester plan updated successfully.' });
});

apiRouter.delete('/semester-plans/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const deleted = db.scoped(req.user!.id).deleteSemesterPlan(id);
  if (!deleted) return res.status(404).json({ error: 'Semester plan not found.' });
  return res.json({ message: 'Semester plan deleted.' });
});

// ==========================================
// 8. CAMSCANNER RECEIPT SCANNER & OCR (RLS-SCOPED)
// ==========================================

apiRouter.get('/receipts', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const receipts = db.scoped(req.user!.id).getReceipts();
  return res.json({ data: receipts });
});

apiRouter.post('/receipts/process', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const { file_name, file_data_base64, mime_type, file_size } = req.body;

  if (!file_data_base64 || typeof file_data_base64 !== 'string') {
    return res.status(400).json({ error: 'Receipt image data is required.' });
  }
  if (file_data_base64.length > 10 * 1024 * 1024) {
    return res.status(413).json({ error: 'Receipt image exceeds 10MB limit.' });
  }

  const ocrResult = await parseReceiptOCR(
    file_data_base64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, ''),
    mime_type || 'image/jpeg'
  );

  const receipt: Receipt = {
    id: `rc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    user_id: req.user!.id,
    file_name: cleanBoundedText(file_name || `receipt_${Date.now()}.jpg`, 140),
    file_data_base64,
    mime_type: cleanBoundedText(mime_type || 'image/jpeg', 60),
    file_size: Number(file_size) || file_data_base64.length,
    merchant: ocrResult.merchant,
    total_amount: ocrResult.total_amount,
    date: ocrResult.date,
    category: ocrResult.category,
    line_items: ocrResult.line_items,
    status: 'processed',
    created_at: new Date().toISOString(),
  };

  const saved = db.scoped(req.user!.id).saveReceipt(receipt);

  return res.json({
    data: saved,
    ocr: ocrResult,
    message: 'Receipt document scanned and digitized successfully.',
  });
});

apiRouter.delete('/receipts/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const deleted = db.scoped(req.user!.id).deleteReceipt(id);
  if (!deleted) return res.status(404).json({ error: 'Receipt not found.' });
  return res.json({ message: 'Receipt deleted.' });
});

// ==========================================
// 9. SMART STUDENT MONEY COACH AI & VOICE (RLS-SCOPED)
// ==========================================

const handleCoachInsights = async (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;
  const scoped = db.scoped(user.id);
  const transactions = scoped.getTransactions();
  const budgets = scoped.getBudgets();
  const goals = scoped.getGoals();

  try {
    const analysis = await analyzeStudentFinances(user, transactions, budgets, goals);
    return res.json({ data: analysis });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to generate financial advice: ' + err.message });
  }
};

apiRouter.get('/ai/coach', requireAuth, handleCoachInsights);
apiRouter.get('/coach', requireAuth, handleCoachInsights);

apiRouter.post('/ai/voice-parse', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const { transcript } = req.body;
  if (!transcript || typeof transcript !== 'string') {
    return res.status(400).json({ error: 'Voice transcript string is required.' });
  }
  const cleanTranscript = transcript.trim().slice(0, 600);
  const parsed = await parseVoiceExpense(cleanTranscript, req.user!.currency || 'PKR');
  return res.json({ data: parsed });
});

apiRouter.post('/ai/chat', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const { message, history } = req.body;
  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: 'Message text is required.' });
  }

  try {
    const user = req.user!;
    const scoped = db.scoped(user.id);
    const transactions = scoped.getTransactions();
    const budgets = scoped.getBudgets();
    const goals = scoped.getGoals();

    const reply = await chatFinancialAdvisor(
      user,
      message.trim().slice(0, 1200),
      Array.isArray(history) ? history.slice(-20) : [],
      transactions,
      budgets,
      goals
    );

    return res.json({ reply });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to process AI chat: ' + err.message });
  }
});

// ==========================================
// 10. SUBSCRIPTIONS & MONETIZATION (RLS-SCOPED)
// ==========================================

const PLANS_CONFIG = [
  {
    id: 'free',
    name: 'Free Starter',
    tagline: 'Essential personal & business tracking',
    price_pkr: 0,
    billing_period: 'forever',
    features: [
      'Basic income and expense tracking',
      '1 Monthly overall budget limit',
      'Recent transactions list',
      'Basic dashboard overview',
      'Manual expense entry',
    ],
    limitations: [
      'No AI Financial Advisor insights',
      'Single savings goal only',
      'No receipt OCR scanner',
      'No PDF / CSV financial statements',
    ],
  },
  {
    id: 'premium',
    name: 'PaisaTrack Premium',
    tagline: 'Most Popular for Individuals & Freelancers',
    price_pkr: 525,
    billing_period: 'monthly',
    popular: true,
    features: [
      'Everything in Free',
      'AI Financial Advisor (Gemini 2.5 Flash insights & forecast)',
      'Multiple category budgets & threshold warnings',
      'Up to 5 active savings goals with pace calculator',
      'CamScanner receipt scanner with auto OCR',
      'Family Sharing Hub (up to 4 family members)',
      'Target & Goals Planner tool',
      'CSV & PDF statement export',
      'Voice-based quick transaction entry',
    ],
  },
  {
    id: 'pro',
    name: 'PaisaTrack Pro VIP',
    tagline: 'Unlimited Power for Businesses & Power Users',
    price_pkr: 775,
    billing_period: 'monthly',
    features: [
      'Everything in Premium',
      'Unlimited Family Sharing members, shared vaults & split budgets',
      'Unlimited AI Financial Advisor queries & real-time chat',
      'Unlimited savings goals & custom milestone trackers',
      'Unlimited CamScanner multi-page PDF generation',
      'Mobile SMS auto-sync & bank alert logger',
      'Advanced scenario stress testing for cashflow planner',
      'VIP Priority verified account badge',
    ],
  },
];

const EASYPAISA_RECEIVER_CONFIG = {
  method: 'EasyPaisa',
  accountNumber: process.env.EASYPAISA_RECEIVER_NUMBER || '03707481051',
  accountTitle: process.env.EASYPAISA_ACCOUNT_TITLE || 'PaisaTrack AI Official',
};

apiRouter.get('/subscriptions/plans', (_req, res) => {
  return res.json({
    plans: PLANS_CONFIG,
    paymentReceiver: EASYPAISA_RECEIVER_CONFIG,
  });
});

apiRouter.get('/subscriptions/current', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;
  const history = db.scoped(user.id).getSubscriptions();
  const currentPlan = PLANS_CONFIG.find((p) => p.id === user.plan) || PLANS_CONFIG[0];

  return res.json({
    currentPlan,
    planId: user.plan,
    expiresAt: user.plan_expires_at,
    history,
    paymentReceiver: EASYPAISA_RECEIVER_CONFIG,
  });
});

// Real EasyPaisa Transfer + TID Verification Flow
apiRouter.post('/subscriptions/upgrade', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { plan_id, payment_method, mobile_or_card_no, transaction_tid } = req.body;

  const targetPlan = PLANS_CONFIG.find((p) => p.id === plan_id);
  if (!targetPlan || targetPlan.id === 'free') {
    return res.status(400).json({ error: 'Please select a valid paid plan (Premium or Pro).' });
  }

  if (!payment_method) {
    return res.status(400).json({ error: 'Payment method is required (EasyPaisa, JazzCash, Bank Transfer).' });
  }

  const senderClean = cleanBoundedText(mobile_or_card_no, 30);
  if (senderClean.length < 10) {
    return res.status(400).json({ error: 'Please enter a valid sender EasyPaisa/mobile or account number.' });
  }

  const cleanTid = String(transaction_tid || '').trim().toUpperCase();
  if (!/^[A-Z0-9-]{6,32}$/.test(cleanTid)) {
    return res.status(400).json({
      error: 'Please enter the valid EasyPaisa Transaction ID (TID) from your payment receipt (6-32 alphanumeric characters).',
    });
  }

  if (db.findSubscriptionByTid(cleanTid)) {
    return res.status(400).json({
      error: `Transaction ID (TID) ${cleanTid} has already been submitted. Please use a unique EasyPaisa TID.`,
    });
  }

  const matchedSms = db.matchEasyPaisaSmsForTid(cleanTid, targetPlan.price_pkr);
  const expires = new Date();
  expires.setMonth(expires.getMonth() + 1);

  const subRecord: SubscriptionRecord = {
    id: `sub_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    user_id: req.user!.id,
    plan: targetPlan.id as 'premium' | 'pro',
    amount_pkr: targetPlan.price_pkr,
    billing_cycle: 'monthly',
    status: matchedSms ? 'active' : 'pending',
    payment_method: `${cleanBoundedText(payment_method, 30)} (${senderClean})`,
    reference_no: cleanTid,
    sender_number: senderClean,
    receiver_number: EASYPAISA_RECEIVER_CONFIG.accountNumber,
    transaction_tid: cleanTid,
    verified_by: matchedSms ? 'auto-sms-sync' : undefined,
    verified_at: matchedSms ? new Date().toISOString() : undefined,
    created_at: new Date().toISOString(),
    expires_at: expires.toISOString(),
  };

  db.scoped(req.user!.id).recordSubscription(subRecord);

  if (matchedSms) {
    return res.json({
      success: true,
      pending: false,
      subscription: subRecord,
      message: `EasyPaisa TID ${cleanTid} verified automatically via SMS sync! Your account is now upgraded to ${targetPlan.name}.`,
    });
  }

  return res.status(202).json({
    success: true,
    pending: true,
    subscription: subRecord,
    message: `Payment proof submitted (TID: ${cleanTid}) for Rs ${targetPlan.price_pkr} sent to EasyPaisa ${EASYPAISA_RECEIVER_CONFIG.accountNumber}. Your plan will activate once verified by the owner.`,
  });
});

// ==========================================
// 11. PUBLIC USAGE COUNTER & PRIVACY-SAFE ADMIN ROUTE
// ==========================================

apiRouter.get('/stats/usage', (_req, res: Response) => {
  const usage = db.getPublicUsageStats();
  // Never expose financial/activity metrics or user identities publicly
  return res.json({
    totalUsers: usage.totalUsers,
    activeNow: usage.activeNow,
    activeToday: usage.activeToday,
    newToday: usage.newToday,
  });
});

apiRouter.get('/admin/stats', requireAdmin, (_req: AuthenticatedRequest, res: Response) => {
  const stats = db.getSystemStats();
  const rawUsers = db.getAllUsers();
  const userMap = new Map(rawUsers.map((u) => [u.id, u]));

  // Admins can view aggregate metrics & anonymized roster, NEVER other users' private PII or financial ledgers
  const allUsers = rawUsers
    .map((u) => ({
      id: u.id,
      name: `${u.name.split(' ')[0]} ${u.name.split(' ')[1] ? `${u.name.split(' ')[1][0]}.` : ''}`.trim(),
      email: maskEmail(u.email),
      university: 'Private Workspace',
      role: u.role,
      plan: u.plan,
      last_active_at: u.last_active_at,
      created_at: u.created_at,
    }))
    .sort((a, b) => {
      const ta = new Date(a.last_active_at || a.created_at).getTime();
      const tb = new Date(b.last_active_at || b.created_at).getTime();
      return tb - ta;
    });

  const subscriptionRequests = db.getAllSubscriptions().map((s) => {
    const owner = userMap.get(s.user_id);
    return {
      ...s,
      user_name: owner ? `${owner.name.split(' ')[0]} ${owner.name.split(' ')[1]?.[0] || ''}.`.trim() : 'Account Holder',
      user_email: owner ? maskEmail(owner.email) : '***',
      sender_number: s.sender_number ? maskPhone(s.sender_number) : undefined,
      payment_method: maskPhone(s.payment_method),
    };
  });

  return res.json({
    stats,
    users: allUsers,
    subscriptions: subscriptionRequests,
    paymentReceiver: EASYPAISA_RECEIVER_CONFIG,
    privacyPolicy: 'Strict per-UID isolation active: user ledgers, budgets, goals, receipts, and full PII are inaccessible to admins.',
    system: {
      node_version: process.version,
      platform: process.platform,
      database: 'Strict Per-User RLS Isolated Store',
      status: 'Healthy & Operational',
    },
  });
});

apiRouter.post('/admin/subscriptions/:subId/approve', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const updated = db.approveSubscription(req.params.subId, req.user!.email);
  if (!updated) {
    return res.status(404).json({ error: 'Payment submission not found.' });
  }
  return res.json({
    success: true,
    subscription: updated,
    message: `Approved TID ${updated.transaction_tid || updated.reference_no} and activated ${updated.plan.toUpperCase()} plan.`,
  });
});

apiRouter.post('/admin/subscriptions/:subId/reject', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const updated = db.rejectSubscription(req.params.subId, req.user!.email);
  if (!updated) {
    return res.status(404).json({ error: 'Payment submission not found.' });
  }
  return res.json({
    success: true,
    subscription: updated,
    message: `Rejected payment submission ${updated.transaction_tid || updated.reference_no}.`,
  });
});

// ==========================================
// 12. MOBILE SMS EXPENSE & BUDGET INBOUND SYNC
// ==========================================

function resolveUserForSms(req: any): User | undefined {
  if (req.user) return req.user;

  // Strictly require an exact per-user webhook token — never fall back to any default/demo account
  const token =
    req.query?.token ||
    req.body?.token ||
    req.body?.secret ||
    req.headers?.['x-sms-secret'] ||
    req.headers?.['x-api-key'];

  if (token && typeof token === 'string' && token.trim().length >= 8) {
    return db.findUserBySmsToken(token.trim());
  }

  return undefined;
}

async function handleInboundSms(req: any, res: Response) {
  const targetUser = resolveUserForSms(req);
  if (!targetUser) {
    return res.status(401).json({
      error: 'Unauthorized SMS. Please provide a valid webhook token (?token=...) or register your phone number.',
    });
  }

  const rawMessage =
    req.body?.message ||
    req.body?.body ||
    req.body?.text ||
    req.body?.content ||
    req.body?.sms ||
    req.query?.message ||
    req.query?.text;

  if (!rawMessage || typeof rawMessage !== 'string' || !rawMessage.trim()) {
    return res.status(400).json({
      error: 'Message content is required. Send { message: "Paid Rs 450 biryani" } or ?message=...',
    });
  }

  const senderNumber =
    req.body?.sender ||
    req.body?.from ||
    req.body?.phone ||
    req.body?.sender_number ||
    req.query?.from ||
    req.query?.sender ||
    targetUser.phone_number ||
    'Mobile SMS';

  try {
    const parsed = await parseSmsExpense(rawMessage, targetUser.currency || 'PKR', targetUser);
    let createdTx: Transaction | undefined;
    let createdBudget: Budget | undefined;
    let updatedGoal: SavingsGoal | undefined;
    let actionMessage = '';

    const scoped = db.scoped(targetUser.id);
    if (parsed.action === 'expense' || parsed.action === 'income') {
      createdTx = {
        id: `tx_sms_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        user_id: targetUser.id,
        type: parsed.action,
        amount: parsed.amount,
        category: parsed.category,
        description: parsed.description,
        date: new Date().toISOString().split('T')[0],
        payment_method: parsed.payment_method,
        merchant: parsed.merchant,
        tags: ['Mobile SMS', parsed.payment_method],
        created_at: new Date().toISOString(),
      };
      scoped.createTransaction(createdTx);
      actionMessage = `ایس ایم ایس کامیابی سے محفوظ ہو گیا: ${targetUser.currency} ${parsed.amount} برائے "${parsed.description}" (${parsed.category})`;
    } else if (parsed.action === 'budget') {
      const category = parsed.budgetTargetCategory || parsed.category || 'Overall';
      const existing = scoped.getBudgets().find((b) => b.category.toLowerCase() === category.toLowerCase());
      if (existing) {
        existing.amount = parsed.amount;
        scoped.updateBudget(existing.id, { amount: parsed.amount });
        createdBudget = existing;
      } else {
        createdBudget = {
          id: `bg_sms_${Date.now()}`,
          user_id: targetUser.id,
          category,
          period: 'monthly',
          amount: parsed.amount,
          threshold_percent: 80,
          is_active: true,
          created_at: new Date().toISOString(),
        };
        scoped.createBudget(createdBudget);
      }
      actionMessage = `بجٹ کامیابی سے سیو ہو گیا: ${category} کیلئے ${targetUser.currency} ${parsed.amount}`;
    } else if (parsed.action === 'goal') {
      const goals = scoped.getGoals();
      const matchGoal =
        goals.find((g) => parsed.goalTargetTitle && g.title.toLowerCase().includes(parsed.goalTargetTitle.toLowerCase())) ||
        goals.find((g) => g.status === 'active') ||
        goals[0];

      if (matchGoal) {
        const updated = scoped.depositToGoal(matchGoal.id, parsed.amount);
        updatedGoal = updated?.goal;
        actionMessage = `سیونگ گول میں ${targetUser.currency} ${parsed.amount} جمع ہو گئے: "${matchGoal.title}"`;
      } else {
        const newGoal: SavingsGoal = {
          id: `gl_sms_${Date.now()}`,
          user_id: targetUser.id,
          title: parsed.goalTargetTitle || 'Personal Savings Goal',
          target_amount: parsed.amount * 5,
          current_amount: parsed.amount,
          target_date: new Date(Date.now() + 90 * 86400000).toISOString().split('T')[0],
          priority: 'medium',
          status: 'active',
          created_at: new Date().toISOString(),
        };
        scoped.createGoal(newGoal);
        updatedGoal = newGoal;
        actionMessage = `نیا سیونگ گول بنایا گیا اور ${targetUser.currency} ${parsed.amount} جمع ہو گئے`;
      }
    }

    const log: SmsLog = {
      id: `sms_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      user_id: targetUser.id,
      sender_number: String(senderNumber),
      raw_text: rawMessage,
      parsed_type: parsed.action,
      parsed_amount: parsed.amount,
      parsed_category: parsed.category,
      parsed_description: parsed.description,
      payment_method: parsed.payment_method,
      status: 'processed',
      transaction_id: createdTx?.id,
      budget_id: createdBudget?.id,
      goal_id: updatedGoal?.id,
      ai_parsed: parsed.isAiParsed,
      notes: parsed.notes,
      created_at: new Date().toISOString(),
    };
    scoped.saveSmsLog(log);

    return res.json({
      success: true,
      message: actionMessage,
      parsed,
      log,
      transaction: createdTx,
      budget: createdBudget,
      goal: updatedGoal,
    });
  } catch (err: any) {
    console.error('Error processing SMS webhook:', err);
    return res.status(500).json({ error: 'Failed to process mobile SMS: ' + err.message });
  }
}

// Inbound webhook routes (POST-only to prevent GET state mutations)
apiRouter.post('/sms/inbound', handleInboundSms);
apiRouter.post('/sms/webhook', handleInboundSms);

// Simulate / manual SMS paste (Authenticated user)
apiRouter.post('/sms/simulate', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const { message, sender } = req.body;
  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: 'Message text is required.' });
  }
  req.body.message = message;
  req.body.sender = sender || req.user!.phone_number;
  return handleInboundSms(req, res);
});

// Get user SMS logs (RLS-scoped)
apiRouter.get('/sms/logs', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const logs = db.scoped(req.user!.id).getSmsLogs();
  return res.json({ data: logs });
});

// Delete an SMS log (RLS-scoped)
apiRouter.delete('/sms/logs/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const deleted = db.scoped(req.user!.id).deleteSmsLog(id);
  if (!deleted) return res.status(404).json({ error: 'SMS log entry not found.' });
  return res.json({ message: 'SMS log deleted.' });
});

// Get SMS webhook config and phone number
apiRouter.get('/sms/config', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;
  return res.json({
    phone_number: user.phone_number || '',
    sms_webhook_token: user.sms_webhook_token || `sms_${crypto.randomBytes(12).toString('hex')}`,
  });
});

// Update SMS webhook config
apiRouter.put('/sms/config', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { phone_number, regenerate_token } = req.body;
  const newToken = regenerate_token
    ? `sms_${crypto.randomBytes(12).toString('hex')}`
    : undefined;

  const updated = db.updateUserSmsConfig(req.user!.id, phone_number, newToken);
  return res.json({
    phone_number: updated?.phone_number,
    sms_webhook_token: updated?.sms_webhook_token,
    message: 'SMS Configuration updated successfully.',
  });
});

// ==========================================
// 13. FAMILY SHARING & HOUSEHOLD HUB ROUTES (STRICT RBAC)
// ==========================================

function getActorMembership(family: FamilyGroup, userId: string) {
  const members = db.getFamilyMembers(family.id);
  const actorMember = members.find((m) => m.user_id === userId);
  const isOwner = family.owner_id === userId;
  const isAdmin = isOwner || actorMember?.role === 'admin';
  const canWrite = isAdmin || actorMember?.role === 'contributor';
  return { members, actorMember, isOwner, isAdmin, canWrite };
}

function buildFamilyHubPayload(family: FamilyGroup) {
  const members = db.getFamilyMembers(family.id);
  const transactions = db.getFamilyTransactions(family.id);
  const goals = db.getFamilyGoals(family.id);

  const now = new Date();
  const curYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const monthTx = transactions.filter((t) => t.date.startsWith(curYm));

  const totalPoolIncome = monthTx
    .filter((t) => t.type === 'income')
    .reduce((acc, t) => acc + t.amount, 0);

  const totalSharedExpense = monthTx
    .filter((t) => t.type === 'expense')
    .reduce((acc, t) => acc + t.amount, 0);

  const enrichedMembers = members.map((m) => {
    const spent = monthTx
      .filter((t) => t.member_id === m.id && t.type === 'expense')
      .reduce((acc, t) => acc + t.amount, 0);
    const contributed = monthTx
      .filter((t) => t.member_id === m.id && t.type === 'income')
      .reduce((acc, t) => acc + t.amount, 0);
    return {
      ...m,
      spent_this_month: spent,
      contributed_this_month: contributed,
    };
  });

  const netFamilySavings = totalPoolIncome - totalSharedExpense;
  const remainingBudget = Math.max(0, family.shared_monthly_budget - totalSharedExpense);
  const budgetUtilization =
    family.shared_monthly_budget > 0
      ? Math.round((totalSharedExpense / family.shared_monthly_budget) * 100)
      : 0;

  return {
    family,
    members: enrichedMembers,
    transactions,
    goals,
    summary: {
      totalPoolIncome,
      totalSharedExpense,
      netFamilySavings,
      remainingBudget,
      budgetUtilization,
    },
  };
}

apiRouter.get('/family', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const family = db.getUserFamily(req.user!.id);
  if (!family) {
    return res.json({
      family: null,
      members: [],
      transactions: [],
      goals: [],
      summary: {
        totalPoolIncome: 0,
        totalSharedExpense: 0,
        netFamilySavings: 0,
        remainingBudget: 0,
        budgetUtilization: 0,
      },
    });
  }
  return res.json(buildFamilyHubPayload(family));
});

apiRouter.post('/family', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { name, shared_monthly_budget } = req.body;
  const cleanName = cleanBoundedText(name, 80);
  if (!cleanName) {
    return res.status(400).json({ error: 'Family hub name is required.' });
  }

  const user = req.user!;
  if (db.getUserFamily(user.id)) {
    return res.status(400).json({ error: 'You already belong to a Family Hub.' });
  }

  const famId = `fam_${Date.now()}`;
  const inviteCode = `FAM-${crypto.randomBytes(3).toString('hex').toUpperCase()}-PK`;
  const budgetAmt = parseBoundedPositiveAmount(shared_monthly_budget) ?? 100000;

  const group: FamilyGroup = {
    id: famId,
    name: cleanName,
    owner_id: user.id,
    invite_code: inviteCode,
    shared_monthly_budget: budgetAmt,
    currency: user.currency || 'PKR',
    created_at: new Date().toISOString(),
  };

  const ownerMember: FamilyMember = {
    id: `fmem_${Date.now()}`,
    family_id: famId,
    user_id: user.id,
    name: user.name,
    email: user.email,
    relation: 'Owner',
    role: 'admin',
    spending_limit: group.shared_monthly_budget,
    status: 'active',
    avatar_color: 'bg-indigo-600',
    joined_at: new Date().toISOString(),
  };

  db.createFamilyGroup(group, ownerMember);
  return res.status(201).json({
    ...buildFamilyHubPayload(group),
    message: 'Family Sharing Hub created successfully!',
  });
});

apiRouter.post('/family/join', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { invite_code } = req.body;
  if (!invite_code || !String(invite_code).trim()) {
    return res.status(400).json({ error: 'Please enter a valid family invite code.' });
  }

  const group = db.getFamilyByInviteCode(String(invite_code));
  if (!group) {
    return res.status(404).json({ error: 'No Family Hub found with that invite code.' });
  }

  const members = db.getFamilyMembers(group.id);
  const existing = members.find(
    (m) => m.user_id === req.user!.id || (m.email && m.email.toLowerCase() === req.user!.email.toLowerCase())
  );

  if (existing) {
    if (!existing.user_id || existing.status !== 'active') {
      db.updateFamilyMember(group.id, existing.id, { user_id: req.user!.id, status: 'active' });
    }
  } else {
    const colors = ['bg-emerald-600', 'bg-violet-600', 'bg-amber-600', 'bg-rose-600', 'bg-sky-600'];
    const newMember: FamilyMember = {
      id: `fmem_${Date.now()}`,
      family_id: group.id,
      user_id: req.user!.id,
      name: req.user!.name,
      email: req.user!.email,
      relation: 'Other',
      role: 'contributor',
      spending_limit: Math.round(group.shared_monthly_budget * 0.25),
      status: 'active',
      avatar_color: colors[members.length % colors.length],
      joined_at: new Date().toISOString(),
    };
    db.addFamilyMember(newMember);
  }

  return res.json({
    ...buildFamilyHubPayload(group),
    message: `Joined ${group.name} successfully!`,
  });
});

apiRouter.put('/family', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const family = db.getUserFamily(req.user!.id);
  if (!family) return res.status(404).json({ error: 'Family hub not found.' });

  const { isAdmin } = getActorMembership(family, req.user!.id);
  if (!isAdmin) {
    return res.status(403).json({ error: 'Only Family Hub owners or admins can update hub settings.' });
  }

  const { name, shared_monthly_budget, regenerate_code } = req.body;
  const updates: Partial<FamilyGroup> = {};
  if (name && cleanBoundedText(name, 80)) updates.name = cleanBoundedText(name, 80);
  if (shared_monthly_budget !== undefined) {
    const parsedBudget = parseBoundedPositiveAmount(shared_monthly_budget);
    if (parsedBudget !== null) updates.shared_monthly_budget = parsedBudget;
  }
  if (regenerate_code) {
    updates.invite_code = `FAM-${crypto.randomBytes(3).toString('hex').toUpperCase()}-PK`;
  }

  const updated = db.updateFamilyGroup(family.id, updates);
  return res.json({
    ...buildFamilyHubPayload(updated!),
    message: 'Family settings updated.',
  });
});

apiRouter.post('/family/members', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const family = db.getUserFamily(req.user!.id);
  if (!family) return res.status(404).json({ error: 'Create or join a Family Hub first.' });

  const { members: existingMembers, isAdmin } = getActorMembership(family, req.user!.id);
  if (!isAdmin) {
    return res.status(403).json({ error: 'Only Family Hub owners or admins can add members.' });
  }

  const { name, email, relation, role, spending_limit } = req.body;
  const cleanName = cleanBoundedText(name, 80);
  if (!cleanName) {
    return res.status(400).json({ error: 'Member name is required.' });
  }

  const cleanEmail = email ? cleanBoundedText(email, 120).toLowerCase() : undefined;
  const matchedUser = cleanEmail ? db.findUserByEmail(cleanEmail) : undefined;
  const colors = ['bg-emerald-600', 'bg-violet-600', 'bg-amber-600', 'bg-rose-600', 'bg-sky-600', 'bg-teal-600'];
  const parsedLimit = parseBoundedNonNegativeAmount(spending_limit) ?? 20000;

  const member: FamilyMember = {
    id: `fmem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    family_id: family.id,
    user_id: matchedUser?.id,
    name: cleanName,
    email: cleanEmail,
    relation: ['Owner', 'Spouse', 'Parent', 'Child', 'Sibling', 'Other'].includes(relation) ? relation : 'Other',
    role: ['admin', 'contributor', 'viewer'].includes(role) ? role : 'contributor',
    spending_limit: parsedLimit,
    status: matchedUser ? 'active' : 'invited',
    avatar_color: colors[existingMembers.length % colors.length],
    joined_at: new Date().toISOString(),
  };

  db.addFamilyMember(member);
  return res.status(201).json({
    ...buildFamilyHubPayload(family),
    message: `${member.name} added to ${family.name}!`,
  });
});

apiRouter.put('/family/members/:memberId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const family = db.getUserFamily(req.user!.id);
  if (!family) return res.status(404).json({ error: 'Family hub not found.' });

  const { isAdmin } = getActorMembership(family, req.user!.id);
  if (!isAdmin) {
    return res.status(403).json({ error: 'Only Family Hub owners or admins can update member permissions.' });
  }

  const { memberId } = req.params;
  const { role, spending_limit, relation, status } = req.body;
  const updates: Partial<FamilyMember> = {};
  if (['admin', 'contributor', 'viewer'].includes(role)) updates.role = role;
  if (spending_limit !== undefined) {
    const parsedLimit = parseBoundedNonNegativeAmount(spending_limit);
    if (parsedLimit !== null) updates.spending_limit = parsedLimit;
  }
  if (['Owner', 'Spouse', 'Parent', 'Child', 'Sibling', 'Other'].includes(relation)) updates.relation = relation;
  if (status === 'active' || status === 'invited') updates.status = status;

  const updated = db.updateFamilyMember(family.id, memberId, updates);
  if (!updated) return res.status(404).json({ error: 'Family member not found.' });

  return res.json({
    ...buildFamilyHubPayload(family),
    message: 'Member permissions updated.',
  });
});

apiRouter.delete('/family/members/:memberId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const family = db.getUserFamily(req.user!.id);
  if (!family) return res.status(404).json({ error: 'Family hub not found.' });

  const { isAdmin } = getActorMembership(family, req.user!.id);
  if (!isAdmin) {
    return res.status(403).json({ error: 'Only Family Hub owners or admins can remove members.' });
  }

  const deleted = db.removeFamilyMember(family.id, req.params.memberId);
  if (!deleted) {
    return res.status(400).json({ error: 'Cannot remove owner or member not found.' });
  }

  return res.json({
    ...buildFamilyHubPayload(family),
    message: 'Family member removed.',
  });
});

apiRouter.post('/family/transactions', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const family = db.getUserFamily(req.user!.id);
  if (!family) return res.status(404).json({ error: 'Family hub not found.' });

  const { members, actorMember, canWrite } = getActorMembership(family, req.user!.id);
  if (!canWrite) {
    return res.status(403).json({ error: 'View-only family members cannot record shared transactions.' });
  }

  const { member_id, type, amount, category, description, date, payment_method, split_equally, sync_to_personal } =
    req.body;

  const parsedAmount = parseBoundedPositiveAmount(amount);
  if (parsedAmount === null) {
    return res.status(400).json({ error: 'Amount must be greater than zero and under 1,000,000,000.' });
  }

  const member =
    members.find((m) => m.id === member_id) ||
    actorMember ||
    members[0];

  const txDate = date ? cleanBoundedText(date, 20) : new Date().toISOString().split('T')[0];

  const tx: FamilyTransaction = {
    id: `ftx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    family_id: family.id,
    member_id: member ? member.id : req.user!.id,
    member_name: member ? member.name : req.user!.name,
    type: type === 'income' ? 'income' : 'expense',
    amount: parsedAmount,
    category: category ? cleanBoundedText(category, 60) : type === 'income' ? 'Household Pool' : 'Groceries & Mart',
    description: description ? cleanBoundedText(description, 200) : 'Shared family transaction',
    date: txDate,
    payment_method: payment_method ? cleanBoundedText(payment_method, 40) : 'Cash',
    split_equally: Boolean(split_equally),
    created_at: new Date().toISOString(),
  };

  db.addFamilyTransaction(tx);

  // Optional sync strictly into requesting user's own personal RLS-scoped ledger
  if (sync_to_personal) {
    db.scoped(req.user!.id).createTransaction({
      id: `tx_fam_${Date.now()}`,
      user_id: req.user!.id,
      type: tx.type,
      amount: tx.amount,
      category: tx.category,
      description: `[Family: ${family.name}] ${tx.description}`,
      date: tx.date,
      payment_method: (tx.payment_method as any) || 'Cash',
      merchant: family.name,
      tags: ['Family Sharing'],
      created_at: new Date().toISOString(),
    });
  }

  return res.status(201).json({
    ...buildFamilyHubPayload(family),
    message: 'Shared family transaction recorded!',
  });
});

apiRouter.delete('/family/transactions/:txId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const family = db.getUserFamily(req.user!.id);
  if (!family) return res.status(404).json({ error: 'Family hub not found.' });

  const { actorMember, isAdmin } = getActorMembership(family, req.user!.id);
  const existingTx = db.getFamilyTransactions(family.id).find((t) => t.id === req.params.txId);
  if (!existingTx) return res.status(404).json({ error: 'Transaction not found.' });

  const isCreator =
    (actorMember && existingTx.member_id === actorMember.id) || existingTx.member_id === req.user!.id;
  if (!isAdmin && !isCreator) {
    return res.status(403).json({ error: 'Only admins or the creating member can delete a family transaction.' });
  }

  db.deleteFamilyTransaction(family.id, req.params.txId);

  return res.json({
    ...buildFamilyHubPayload(family),
    message: 'Family transaction deleted.',
  });
});

apiRouter.post('/family/goals', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const family = db.getUserFamily(req.user!.id);
  if (!family) return res.status(404).json({ error: 'Family hub not found.' });

  const { members, actorMember, canWrite } = getActorMembership(family, req.user!.id);
  if (!canWrite) {
    return res.status(403).json({ error: 'View-only family members cannot create shared goals.' });
  }

  const { title, target_amount, current_amount, target_date } = req.body;
  const parsedTarget = parseBoundedPositiveAmount(target_amount);
  const cleanTitle = cleanBoundedText(title, 120);
  if (!cleanTitle || parsedTarget === null) {
    return res.status(400).json({ error: 'Goal title and positive target amount are required.' });
  }

  const selfMember = actorMember || members[0];
  const initialAmt = parseBoundedNonNegativeAmount(current_amount) ?? 0;

  const goal: FamilySharedGoal = {
    id: `fgl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    family_id: family.id,
    title: cleanTitle,
    target_amount: parsedTarget,
    current_amount: initialAmt,
    target_date: target_date ? cleanBoundedText(target_date, 20) : `${new Date().getFullYear() + 1}-01-01`,
    contributors:
      initialAmt > 0 && selfMember
        ? [{ member_id: selfMember.id, member_name: selfMember.name, amount: initialAmt }]
        : [],
    created_at: new Date().toISOString(),
  };

  db.createFamilyGoal(goal);
  return res.status(201).json({
    ...buildFamilyHubPayload(family),
    message: 'Shared family goal created!',
  });
});

apiRouter.post('/family/goals/:goalId/contribute', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const family = db.getUserFamily(req.user!.id);
  if (!family) return res.status(404).json({ error: 'Family hub not found.' });

  const { members, actorMember, canWrite } = getActorMembership(family, req.user!.id);
  if (!canWrite) {
    return res.status(403).json({ error: 'View-only family members cannot contribute to shared goals.' });
  }

  const { amount, member_id } = req.body;
  const parsedAmount = parseBoundedPositiveAmount(amount);
  if (parsedAmount === null) {
    return res.status(400).json({ error: 'Contribution amount must be positive.' });
  }

  const member =
    members.find((m) => m.id === member_id) ||
    actorMember ||
    members[0];

  const updated = db.contributeFamilyGoal(
    family.id,
    req.params.goalId,
    member ? member.id : req.user!.id,
    member ? member.name : req.user!.name,
    parsedAmount
  );

  if (!updated) return res.status(404).json({ error: 'Shared goal not found.' });

  return res.json({
    ...buildFamilyHubPayload(family),
    message: `Added ${family.currency} ${parsedAmount.toLocaleString()} to "${updated.title}"!`,
  });
});

apiRouter.delete('/family/goals/:goalId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const family = db.getUserFamily(req.user!.id);
  if (!family) return res.status(404).json({ error: 'Family hub not found.' });

  const { isAdmin } = getActorMembership(family, req.user!.id);
  if (!isAdmin) {
    return res.status(403).json({ error: 'Only Family Hub owners or admins can remove shared goals.' });
  }

  const deleted = db.deleteFamilyGoal(family.id, req.params.goalId);
  if (!deleted) return res.status(404).json({ error: 'Shared goal not found.' });

  return res.json({
    ...buildFamilyHubPayload(family),
    message: 'Shared family goal removed.',
  });
});
