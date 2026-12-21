/**
 * Helpers for integration base URLs and connectivity ping paths.
 */

// OPNsense's core API has no /api/core/version endpoint (it returns 404).
// firmware/status requires authentication, so it works as a lightweight
// connectivity and credential check.
export const OPNSENSE_PING_PATH = '/api/core/firmware/status';

/** Normalize a user-entered AdGuard Home URL (trailing slash or /control suffix). */
export function normalizeAdGuardBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '').replace(/\/control$/i, '');
}

/** Normalize a user-entered OPNsense URL (trailing slashes). */
export function normalizeOpnsenseBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}
