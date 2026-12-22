/**
 * Habit Hero server entry point.
 * Express app + OIDC session auth + API routes + enforcement scheduler.
 */
import './env.js';
import express from 'express';
import session from 'express-session';
import path from 'path';
import { fileURLToPath } from 'url';
import { sessionStore } from './services/store.js';
import authRoutes from './auth/routes.js';
import routes from './api/routes.js';
import { requireAdmin, requirePageAuth, SESSION_MAX_AGE_MS, isSecureCookie } from './services/auth.js';
import { startScheduler } from './enforcement/scheduler.js';
import { startAccountSyncScheduler } from './crawlers/scheduler.js';
import { bootSync } from './enforcement/sync.js';
import { closePool } from './db/pool.js';

// ESM has no __dirname; derive it from the module URL.
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Last-resort safety net: an unhandled promise rejection must NOT kill the
// server (Express 4 does not catch async handler errors by default). Log it
// and keep serving. This is a backstop; routes guard their own errors too.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection (kept alive):', reason);
});

const app = express();
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '0.0.0.0';

// Behind a TLS-terminating reverse proxy (https://habithero.home.toptee.win),
// trust X-Forwarded-Proto so Secure session cookies are set correctly.
app.set('trust proxy', 1);

app.use(express.json());

app.use(
  session({
    store: sessionStore,
    secret: process.env.SESSION_SECRET ?? 'habit-hero-dev-secret',
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      secure: isSecureCookie(),
      maxAge: SESSION_MAX_AGE_MS, // 30 days
      sameSite: 'lax',
      path: '/',
    },
  })
);

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// Pocket ID OIDC routes (login, callback, error, logout, me)
app.use(authRoutes);

// All admin APIs require an admin session; every API requires a session.
// Individual route handlers still keep their own checks as defense in depth.
app.use('/api/admin', requireAdmin);
app.use('/api', (req, res, next) => {
  if (!(req.session as any)?.user) {
    return res.status(401).json({ error: 'not authenticated' });
  }
  next();
});

// All API routes
app.use(routes);

// Unknown API paths must not fall through to the SPA HTML.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'not found' });
});

// Central error handler (safety net). Routes already guard their own async
// handlers via wrap(), but Express 4 can still surface errors here (e.g. from
// middleware). Turn them into a 500 JSON response instead of a crash.
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Request error:', err);
  const status = (err as any).status ?? (err as any).statusCode ?? 500;
  res.status(status).json({ error: err.message || 'internal error' });
});

// Serve built frontend in production.
// Resolve web/dist relative to THIS FILE, not process.cwd(): in Docker the
// app sits at /app with the server at /app/server and the web build at
// /app/web/dist, so cwd-relative '../web/dist' would resolve to /web/dist
// (missing). __dirname is stable across both layouts (local dev and Docker).
if (process.env.NODE_ENV === 'production') {
  const webDist = path.join(__dirname, '..', '..', 'web', 'dist');
  // Static JS/CSS bundles can load without a session so the error page/SPA
  // shell still renders; app pages below are gated by requirePageAuth.
  app.use('/assets', express.static(path.join(webDist, 'assets')));

  // Unauthenticated app pages 302 -> /auth/login; standard users get 403 on
  // /admin pages. /api and /auth routes were already handled above.
  app.use(requirePageAuth);
  app.use(express.static(webDist, { index: false }));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(webDist, 'index.html'));
  });
}

// Boot: start listening FIRST, then re-assert AdGuard rules in the
// background (self-heal partial pushes). A boot-sync failure (DB not up
// yet, AdGuard down, settings undecryptable) must NOT kill the container —
// the 30s scheduler retries every tick, and Docker restart policies would
// otherwise crash-loop.
async function main() {
  app.listen(PORT, HOST, () => {
    console.log(`Habit Hero server listening on ${HOST}:${PORT}`);
  });
  startScheduler();
  startAccountSyncScheduler().catch((err) => {
    console.error(`Account sync scheduler failed to start: ${(err as Error).message}`);
  });

  // Best-effort initial sync; scheduler will retry if it fails.
  bootSync().catch((err) => {
    console.error(`Boot sync failed (will retry via scheduler): ${(err as Error).message}`);
  });
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});

process.on('SIGTERM', async () => {
  await closePool();
  process.exit(0);
});
