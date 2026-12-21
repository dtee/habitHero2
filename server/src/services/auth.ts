/**
 * Session auth: login (bcrypt verify) + role middleware.
 * Sessions persist in the `sessions` table via express-session-pg-store
 * style JSONB rows (hand-rolled store to avoid an extra dependency).
 */
import bcrypt from 'bcryptjs';
import { query, one, many } from '../db/pool.js';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: 'ADMIN' | 'KID';
}

export async function findUser(username: string) {
  return one<{ id: string; username: string; display_name: string; role: string; password_hash: string }>(
    `SELECT id, username, display_name, role, password_hash FROM users WHERE username = $1`,
    [username]
  );
}

export async function verifyLogin(username: string, password: string): Promise<AuthUser | null> {
  const user = await findUser(username);
  if (!user) return null;
  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) return null;
  await query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [user.id]);
  return { id: user.id, username: user.username, displayName: user.display_name, role: user.role as AuthUser['role'] };
}

export function requireAuth(req: any, res: any, next: any) {
  const user = (req.session as any)?.user as AuthUser | undefined;
  if (!user) return res.status(401).json({ error: 'not authenticated' });
  req.user = user;
  next();
}

export function requireAdmin(req: any, res: any, next: any) {
  const user = (req.session as any)?.user as AuthUser | undefined;
  if (!user) return res.status(401).json({ error: 'not authenticated' });
  if (user.role !== 'ADMIN') return res.status(403).json({ error: 'admin only' });
  req.user = user;
  next();
}
