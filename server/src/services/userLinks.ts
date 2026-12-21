/**
 * Per-user external account link helpers (user_links table).
 * A provider is a short slug such as 'keybr'; a URL must be http(s).
 */
export function normalizeProvider(raw: unknown): string | null {
  const provider = String(raw ?? '').trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,40}$/.test(provider)) return null;
  return provider;
}

export function normalizeLabel(raw: unknown): string | null {
  const label = String(raw ?? '').trim();
  return label ? label.slice(0, 120) : null;
}

export function normalizeLinkUrl(raw: unknown): string | null {
  const value = String(raw ?? '').trim();
  if (!value || value.length > 2000) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return value;
  } catch {
    return null;
  }
}
