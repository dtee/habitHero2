/**
 * Session auth + role authorization for Pocket ID users.
 *
 * Roles are stored lowercase: "admin" has full access, "user" is a standard
 * user and is forbidden from every admin route/mutation.
 */
import { one } from '../db/pool.js';

export type UserRole = 'admin' | 'user';

export interface AuthUser {
  id: string;
  username: string | null;
  email: string | null;
  displayName: string;
  role: UserRole;
}

export const SESSION_COOKIE_NAME = 'connect.sid';
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function isSecureCookie(): boolean {
  // Secure by default. COOKIE_SECURE=false is only for local HTTP testing.
  return process.env.COOKIE_SECURE !== 'false';
}

export function getSessionUser(req: any): AuthUser | null {
  const candidate = req?.session?.user as Partial<AuthUser> | undefined;
  if (!candidate || typeof candidate !== 'object') return null;
  if (typeof candidate.id !== 'string' || !candidate.id) return null;
  if (candidate.role !== 'admin' && candidate.role !== 'user') return null;
  if (typeof candidate.displayName !== 'string') return null;
  return {
    id: candidate.id,
    username: typeof candidate.username === 'string' ? candidate.username : null,
    email: typeof candidate.email === 'string' ? candidate.email : null,
    displayName: candidate.displayName,
    role: candidate.role,
  };
}

export function requireAuth(req: any, res: any, next: any) {
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ error: 'not authenticated' });
  req.user = user;
  next();
}

export function requireAdmin(req: any, res: any, next: any) {
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ error: 'not authenticated' });
  if (user.role !== 'admin') return res.status(403).json({ error: 'admin access required' });
  req.user = user;
  next();
}

function forbiddenPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>403 Forbidden — Habit Hero</title>
  <style>
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; font-family: system-ui, -apple-system, sans-serif; background: #f8fafc; color: #111827; }
    .card { max-width: 440px; width: calc(100% - 32px); background: #fff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 28px; box-shadow: 0 2px 8px rgba(0,0,0,.04); }
    h1 { font-size: 22px; margin: 0 0 8px; }
    p { color: #4b5563; line-height: 1.5; margin: 0 0 18px; }
    a { display: inline-block; padding: 9px 16px; border-radius: 8px; background: #2563eb; color: #fff; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <h1>403 Forbidden</h1>
    <p>You do not have permission to open the admin console. An administrator account is required.</p>
    <a href="/">Back to Home</a>
  </div>
</body>
</html>`;
}

/**
 * Guard for browser/app pages. Unauthenticated visitors are sent to the
 * Pocket ID login flow; authenticated standard users cannot open /admin pages.
 */
export function requirePageAuth(req: any, res: any, next: any) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const user = getSessionUser(req);
  if (!user) {
    if (req.session) {
      req.session.returnTo = req.originalUrl;
      return req.session.save(() => res.redirect(302, '/auth/login'));
    }
    return res.redirect(302, '/auth/login');
  }
  if ((req.path === '/admin' || req.path.startsWith('/admin/')) && user.role !== 'admin') {
    return res.status(403).type('html').send(forbiddenPage());
  }
  req.user = user;
  next();
}

export interface ProvisionUserInput {
  externalId: string;
  email: string | null;
  displayName: string;
  username: string | null;
  role: UserRole;
}

interface UserRow {
  id: string;
  username: string | null;
  email: string | null;
  display_name: string;
  role: UserRole;
}

function mapUser(row: UserRow): AuthUser {
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
  };
}

/**
 * Insert or refresh a user keyed by Pocket ID's immutable `sub` claim.
 * Email/name/role are synced on every login; username is set only on insert
 * (and falls back to NULL if it collides with a legacy username).
 */
export async function provisionUser(input: ProvisionUserInput): Promise<AuthUser> {
  const upsert = async (username: string | null): Promise<AuthUser> => {
    const row = await one<UserRow>(
      `INSERT INTO users (external_id, username, email, display_name, role, last_login_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (external_id) DO UPDATE SET
         email = EXCLUDED.email,
         display_name = EXCLUDED.display_name,
         role = EXCLUDED.role,
         last_login_at = now()
       RETURNING id, username, email, display_name, role`,
      [input.externalId, username, input.email, input.displayName, input.role]
    );
    if (!row) throw new Error('Failed to provision user');
    return mapUser(row);
  };

  try {
    return await upsert(input.username);
  } catch (err) {
    // A legacy username can collide with the new Pocket ID user's username.
    // The immutable external_id is the real identity, so retry without it.
    if ((err as { code?: string }).code === '23505' && input.username) {
      return upsert(null);
    }
    throw err;
  }
}
