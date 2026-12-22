/**
 * Per-user external account helpers (user_accounts table).
 *
 * A user can link multiple accounts per provider (several Keybr profiles,
 * several Khan Academy accounts, etc.). Secrets (for example Khan session
 * cookies) are stored encrypted and never returned by the API.
 */
export interface UserAccountRow {
  id: string;
  user_id: string;
  provider: string;
  label: string | null;
  identifier: string;
  secret_encrypted: string | null;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface SanitizedAccount {
  id: string;
  provider: string;
  label: string | null;
  identifier: string;
  hasSecret: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export function normalizeProvider(raw: unknown): string | null {
  const provider = String(raw ?? '').trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,40}$/.test(provider)) return null;
  return provider;
}

export function normalizeLabel(raw: unknown): string | null {
  const label = String(raw ?? '').trim();
  return label ? label.slice(0, 120) : null;
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validate/normalize an account identifier for its provider.
 *   keybr        -> http(s) profile URL
 *   khan_academy -> Khan username or http(s) profile URL
 *   lichess      -> Lichess username
 *   other        -> any non-empty string (future providers)
 */
export function normalizeIdentifier(provider: string, raw: unknown): string | null {
  const value = String(raw ?? '').trim();
  if (!value || value.length > 2000) return null;

  switch (provider) {
    case 'keybr':
      return isHttpUrl(value) ? value : null;
    case 'khan_academy':
      if (value.includes('://')) return isHttpUrl(value) ? value : null;
      return /^[A-Za-z0-9._@-]{1,200}$/.test(value) ? value : null;
    case 'lichess':
      return /^[A-Za-z0-9_-]{2,30}$/.test(value) ? value : null;
    default:
      return /[\u0000-\u001f]/.test(value) ? null : value;
  }
}

function normalizeCookie(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.name !== 'string' || !c.name || typeof c.value !== 'string') return null;

  const cookie: Record<string, unknown> = { name: c.name, value: c.value };

  if (typeof c.url === 'string' && c.url) {
    if (!isHttpUrl(c.url)) return null;
    cookie.url = c.url;
  } else if (typeof c.domain === 'string' && c.domain) {
    cookie.domain = c.domain;
    cookie.path = typeof c.path === 'string' && c.path ? c.path : '/';
    cookie.secure = Boolean(c.secure);
  } else {
    return null;
  }

  if (typeof c.httpOnly === 'boolean') cookie.httpOnly = c.httpOnly;
  if (typeof c.secure === 'boolean') cookie.secure = c.secure;
  if (c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None') {
    cookie.sameSite = c.sameSite;
  }
  if (typeof c.expires === 'number' && Number.isFinite(c.expires)) cookie.expires = c.expires;
  return cookie;
}

/**
 * Extract a Cookie request header from a copied cURL command, when present.
 */
function extractCookieHeader(raw: string): string {
  const match =
    raw.match(/(?:-H|--header)\s+['"]cookie:\s*([^'"]+)['"]/i) ??
    raw.match(/(?:-b|--cookie)\s+['"]([^'"]+)['"]/i);
  return match ? match[1] : raw;
}

/**
 * Parse a raw `name=value; name2=value2` Cookie header (also accepts a leading
 * `Cookie:` label) into Playwright cookie objects for khanacademy.org.
 */
export function parseCookieHeader(
  raw: string,
  domain = '.khanacademy.org'
): Array<Record<string, unknown>> {
  let header = raw.trim();
  if (/^cookie\s*:/i.test(header)) header = header.replace(/^cookie\s*:/i, '').trim();
  if (!header) return [];
  const cookies: Array<Record<string, unknown>> = [];
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!name) continue;
    cookies.push({
      name,
      value,
      domain,
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    });
  }
  return cookies;
}

/**
 * Parse a Khan Academy session cookie secret. Accepts:
 *  - a JSON array of cookies,
 *  - a Playwright storage-state object `{ cookies: [...] }`,
 *  - a raw `Cookie:` request header (`KAID=...; ...`),
 *  - a copied cURL command containing a Cookie header.
 * Returns the cleaned cookie array, or null when malformed/empty.
 */
export function parseKhanCookies(raw: string): Array<Record<string, unknown>> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const header = extractCookieHeader(raw);
    const headerCookies = parseCookieHeader(header);
    return headerCookies.length ? headerCookies : null;
  }

  let source: unknown = parsed;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const maybe = parsed as { cookies?: unknown };
    if (Array.isArray(maybe.cookies)) source = maybe.cookies;
  }
  if (!Array.isArray(source) || source.length === 0) return null;

  const cookies: Array<Record<string, unknown>> = [];
  for (const item of source) {
    const cookie = normalizeCookie(item);
    if (!cookie) return null;
    cookies.push(cookie);
  }
  return cookies;
}

export function normalizeSecretForProvider(
  provider: string,
  raw: unknown
): { value: string | null; error?: string } {
  let value = '';
  if (typeof raw === 'string') value = raw.trim();
  else if (raw && typeof raw === 'object') value = JSON.stringify(raw);
  if (!value) return { value: null };
  if (value.length > 200_000) return { value: null, error: 'secret is too large' };

  if (provider === 'khan_academy') {
    const cookies = parseKhanCookies(value);
    if (!cookies) {
      return {
        value: null,
        error:
          'secret must be a raw Cookie header (name=value; ...), a copied cURL command, a JSON cookie array, or { cookies: [...] } with name, value and domain/url',
      };
    }
    return { value: JSON.stringify(cookies) };
  }
  return { value };
}

export function sanitizeAccount(row: UserAccountRow): SanitizedAccount {
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    identifier: row.identifier,
    hasSecret: Boolean(row.secret_encrypted),
    isActive: row.is_active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
