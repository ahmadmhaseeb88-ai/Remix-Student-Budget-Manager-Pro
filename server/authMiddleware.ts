import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { db, User } from './db.js';

export const SESSION_COOKIE_NAME = 'paisatrack_session';
const SESSION_TTL_SECONDS = 24 * 60 * 60; // 24 hours

// Generate a cryptographically random signing secret in memory if JWT_SECRET is not provided.
const RUNTIME_EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');

export function getSigningSecret(): string {
  const envSecret = process.env.JWT_SECRET?.trim();
  return envSecret && envSecret.length >= 16 ? envSecret : RUNTIME_EPHEMERAL_SECRET;
}

// In-memory JTI revocation map (jti -> expMs) for immediate logout enforcement
const revokedJtis = new Map<string, number>();

function pruneRevokedJtis() {
  const now = Date.now();
  for (const [jti, expMs] of revokedJtis.entries()) {
    if (expMs <= now) {
      revokedJtis.delete(jti);
    }
  }
}

export function revokeTokenJti(jti?: string, expSeconds?: number) {
  if (!jti) return;
  pruneRevokedJtis();
  const expMs = expSeconds ? expSeconds * 1000 : Date.now() + SESSION_TTL_SECONDS * 1000;
  revokedJtis.set(jti, expMs);
}

export function isJtiRevoked(jti?: string): boolean {
  if (!jti) return false;
  pruneRevokedJtis();
  return revokedJtis.has(jti);
}

export interface AuthenticatedRequest extends Request {
  user?: User;
  authSession?: {
    jti: string;
    exp: number;
    viaCookie: boolean;
  };
}

export function generateToken(user: User): string {
  const jti = crypto.randomUUID();
  return jwt.sign(
    {
      id: user.id,
      email: user.email,
      tv: user.token_version || 1,
      jti,
    },
    getSigningSecret(),
    { expiresIn: SESSION_TTL_SECONDS }
  );
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function setSessionCookie(req: Request, res: Response, token: string) {
  const isHttps =
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    process.env.NODE_ENV === 'production';

  const attributes = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${SESSION_TTL_SECONDS}`,
    'HttpOnly',
    isHttps ? 'Secure' : '',
    isHttps ? 'SameSite=None' : 'SameSite=Lax',
    isHttps ? 'Partitioned' : '',
  ]
    .filter(Boolean)
    .join('; ');

  res.append('Set-Cookie', attributes);
}

export function clearSessionCookie(req: Request, res: Response) {
  const isHttps =
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    process.env.NODE_ENV === 'production';

  const attributes = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
    isHttps ? 'Secure' : '',
    isHttps ? 'SameSite=None' : 'SameSite=Lax',
    isHttps ? 'Partitioned' : '',
  ]
    .filter(Boolean)
    .join('; ');

  res.append('Set-Cookie', attributes);
}

export function extractAuthToken(req: Request): { token: string | null; viaCookie: boolean } {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer && bearer !== 'null' && bearer !== 'undefined') {
      return { token: bearer, viaCookie: false };
    }
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken) {
    return { token: cookieToken, viaCookie: true };
  }
  return { token: null, viaCookie: false };
}

function isOriginTrustedForCookieCsrf(req: Request): boolean {
  const requestedWith = req.headers['x-requested-with'];
  if (requestedWith === 'XMLHttpRequest') {
    return true;
  }
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] as string) || req.headers.host || '';
  if (origin && host) {
    try {
      const parsedOrigin = new URL(origin);
      if (parsedOrigin.host === host) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const { token, viaCookie } = extractAuthToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Authentication required. Please sign in with your account.' });
  }

  // Enforce CSRF protection on cookie-authenticated state-changing requests
  const method = req.method.toUpperCase();
  if (viaCookie && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    if (!isOriginTrustedForCookieCsrf(req)) {
      return res.status(403).json({ error: 'Cross-site request validation failed.' });
    }
  }

  try {
    const decoded = jwt.verify(token, getSigningSecret()) as {
      id: string;
      email: string;
      tv?: number;
      jti?: string;
      exp?: number;
    };

    if (!decoded.id || isJtiRevoked(decoded.jti)) {
      return res.status(401).json({ error: 'Session has been signed out or expired. Please sign in again.' });
    }

    const user = db.findUserById(decoded.id);
    if (!user) {
      return res.status(401).json({ error: 'Account not found or removed.' });
    }

    const expectedTv = user.token_version || 1;
    if ((decoded.tv || 1) !== expectedTv) {
      return res.status(401).json({ error: 'Session expired due to security reset. Please sign in again.' });
    }

    db.touchUserActivity(user.id);
    req.user = user;
    req.authSession = {
      jti: decoded.jti || '',
      exp: decoded.exp || 0,
      viaCookie,
    };
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired session. Please sign in again.' });
  }
}

export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  requireAuth(req, res, () => {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied. Administrator privilege required.' });
    }
    next();
  });
}
