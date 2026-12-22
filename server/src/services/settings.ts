/**
 * Settings accessor — integration config lives in the settings table
 * (replaces the old repo's plaintext accounts.json / .env credentials).
 * Secrets are decrypted with APP_SECRET (AES-256-GCM).
 */
import crypto from 'crypto';
import { one, query, many } from '../db/pool.js';

const APP_SECRET = process.env.APP_SECRET ?? 'habit-hero-dev-secret-change-me';

function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest();
}

export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(APP_SECRET), iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${enc.toString('base64')}:${tag.toString('base64')}`;
}

export function decryptSecret(stored: string): string {
  const parts = stored.split(':');
  if (parts[0] !== 'v1' || parts.length !== 4) return stored; // plaintext fallback (pre-encryption rows)
  const iv = Buffer.from(parts[1], 'base64');
  const enc = Buffer.from(parts[2], 'base64');
  const tag = Buffer.from(parts[3], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(APP_SECRET), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

export interface AppSettings {
  adguardUrl: string;
  adguardUsername: string;
  adguardPassword: string;
  opnsenseUrl: string;
  opnsenseUsername: string;
  opnsensePassword: string;
  timezone: string;
  browserlessUrl: string;
  /** Enforcement sync cadence in minutes (default 5). */
  enforcementCadenceMinutes: number;
}

const DEFAULT_ENFORCEMENT_CADENCE_MINUTES = 5;

/**
 * Parse the enforcement sync cadence (minutes). Falls back to the default
 * (5) for missing, non-numeric, or out-of-range values. Clamped to [1, 1440].
 */
export function parseEnforcementCadence(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_ENFORCEMENT_CADENCE_MINUTES;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_ENFORCEMENT_CADENCE_MINUTES;
  return Math.min(1440, Math.max(1, Math.round(value)));
}

export async function getSettings(): Promise<AppSettings> {
  const rows = await many<{ key: string; value: string; is_secret: boolean }>(
    `SELECT key, value, is_secret FROM settings`
  );
  const map: Record<string, string> = {};
  for (const row of rows) {
    map[row.key] = row.is_secret ? decryptSecret(row.value) : row.value;
  }
  return {
    adguardUrl: map['adguard.url'] ?? '',
    adguardUsername: map['adguard.username'] ?? '',
    adguardPassword: map['adguard.password'] ?? '',
    opnsenseUrl: map['opnsense.url'] ?? '',
    opnsenseUsername: map['opnsense.username'] ?? '',
    opnsensePassword: map['opnsense.password'] ?? '',
    timezone: map['timezone'] ?? 'America/Los_Angeles',
    browserlessUrl: map['browserless.url'] ?? '',
    enforcementCadenceMinutes: parseEnforcementCadence(map['enforcement.cadence_minutes']),
  };
}

export async function updateSetting(key: string, value: string, isSecret: boolean, actorId?: string): Promise<void> {
  const stored = isSecret ? encryptSecret(value) : value;
  await query(
    `INSERT INTO settings (key, value, is_secret, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (key) DO UPDATE
     SET value = EXCLUDED.value, is_secret = EXCLUDED.is_secret,
         updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [key, stored, isSecret, actorId ?? null]
  );
}
