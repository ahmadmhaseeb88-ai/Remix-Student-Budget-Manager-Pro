import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { apiRouter, googleOAuthCallbackHandler } from './apiRouter.js';

dotenv.config();

function isAllowedCorsOrigin(origin: string | undefined): boolean {
  // Allow same-origin / server-to-server requests without an Origin header
  if (!origin) return true;

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }

    if (process.env.APP_URL) {
      try {
        const appUrl = new URL(process.env.APP_URL);
        if (parsed.origin === appUrl.origin) return true;
      } catch {
        // Ignore malformed APP_URL
      }
    }

    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1') return true;
    if (host.endsWith('.run.app') || host.endsWith('.vercel.app')) return true;
    return false;
  } catch {
    return false;
  }
}

export function createApiApp() {
  const app = express();
  app.set('trust proxy', 1);

  // Security headers (preserve iframe compatibility without X-Frame-Options)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Strict origin-checked CORS (never wildcard * with authenticated endpoints)
  app.use(
    cors({
      origin: (origin, callback) => {
        if (isAllowedCorsOrigin(origin)) {
          callback(null, true);
        } else {
          callback(new Error('Origin not allowed by CORS policy'));
        }
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    })
  );

  // 50mb limit to handle high-resolution CamScanner receipt photo uploads
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  // Health endpoint (non-sensitive operational check)
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      app: 'PaisaTrack AI',
      time: new Date().toISOString(),
      google_oauth_configured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    });
  });

  // Google OAuth callback at top-level path (/auth/google/callback)
  app.get(['/auth/google/callback', '/auth/google/callback/'], googleOAuthCallbackHandler);

  // Mount the core API routes
  app.use('/api', apiRouter);

  // Explicit JSON 404 handler for any unmatched /api routes
  app.all('/api/*', (req, res) => {
    res.status(404).json({ error: `API endpoint ${req.method} ${req.originalUrl} not found.` });
  });

  // Global error handler
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('Unhandled server error:', err?.message || err);
    const status = err?.message?.includes('CORS') ? 403 : 500;
    res.status(status).json({ error: status === 403 ? 'Cross-origin request denied.' : 'Internal server error occurred.' });
  });

  return app;
}
