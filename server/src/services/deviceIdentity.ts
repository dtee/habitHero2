/**
 * Pure helpers for classifying login IPs, normalizing MAC addresses, and
 * generating safe, unique AdGuard client names (`hh-<device-name>`).
 */
import net from 'node:net';

export type IpScope = 'internal' | 'external';

export interface IpClassification {
  scope: IpScope;
  /** True for 127.0.0.0/8 and ::1. Loopback is never a physical device. */
  isLoopback: boolean;
  /** True for RFC1918 IPv4 addresses eligible for OPNsense/AdGuard. */
  isLan: boolean;
}

/**
 * Normalize an IP address from Express/admin input. IPv4-mapped IPv6
 * (`::ffff:10.0.0.5`) becomes plain IPv4. Returns null for invalid values.
 */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (!value) return null;
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1);
  }
  const mapped = value.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped) value = mapped[1];
  if (net.isIP(value) === 0) return null;
  return value.toLowerCase();
}

export function classifyIp(raw: string | null | undefined): IpClassification | null {
  const ip = normalizeIp(raw);
  if (!ip) return null;

  if (ip === '::1') {
    return { scope: 'internal', isLoopback: true, isLan: false };
  }

  if (net.isIP(ip) === 4) {
    const octets = ip.split('.').map(Number);
    const [a, b] = octets;
    if (a === 127) {
      return { scope: 'internal', isLoopback: true, isLan: false };
    }
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return { scope: 'internal', isLoopback: false, isLan: true };
    }
    return { scope: 'external', isLoopback: false, isLan: false };
  }

  // IPv6 (including ULA/link-local) is recorded as external in v1: MAC lookup
  // via NDP and IPv6 AdGuard device IDs are out of scope.
  return { scope: 'external', isLoopback: false, isLan: false };
}

/** Normalize a 6-byte MAC address to lowercase colon-separated form. */
export function normalizeMac(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const compact = raw.trim().replace(/[:-]/g, '');
  if (!/^[0-9a-fA-F]{12}$/.test(compact)) return null;
  const lower = compact.toLowerCase();
  return lower.match(/.{2}/g)!.join(':');
}

/** Sanitize a device name into a safe AdGuard client-name slug. */
export function deviceSlug(name: string): string {
  const slug = (name ?? '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .toLowerCase()
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'device';
}

/** Build a unique managed client name `hh-<slug>` from a device name. */
export function generateClientName(deviceName: string, existingNames: Iterable<string>): string {
  const base = `hh-${deviceSlug(deviceName)}`;
  const taken = new Set([...existingNames].map((n) => n.toLowerCase()));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 10_000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  // Practically unreachable; keeps the return type total.
  return `${base}-${Date.now()}`;
}

export function isManagedClientName(name: string): boolean {
  return typeof name === 'string' && name.startsWith('hh-') && name.length > 3;
}
