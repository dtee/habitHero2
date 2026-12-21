/**
 * Habit Hero server entry point.
 * Express app + session auth + API routes + enforcement scheduler.
 */
import express from 'express';
import session from 'express-session';
import path from 'path';
import { fileURLToPath } from 'url';
import { sessionStore } from './services/store.js';
import routes from './api/routes.js';
import { startScheduler } from './enforcement/scheduler.js';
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

app.use(express.json());

app.use(
  session({
    store: sessionStore,
    secret: process.env.SESSION_SECRET ?? 'habit-hero-dev-secret',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
      sameSite: 'lax',
    },
  })
);

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// All API routes
app.use(routes);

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
  app.use(express.static(webDist));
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
  app.listen(PORT, () => {
    console.log(`Habit Hero server listening on port ${PORT}`);
  });
  startScheduler();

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
