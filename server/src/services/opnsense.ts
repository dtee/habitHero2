/**
 * OPNsense client — connectivity check plus ARP lookups used to resolve a
 * device's MAC address from its internal IP.
 */
import axios from 'axios';
import { getSettings, type AppSettings } from './settings.js';
import { normalizeOpnsenseBaseUrl, OPNSENSE_PING_PATH } from './integrationUrls.js';
import { normalizeIp, normalizeMac } from './deviceIdentity.js';

const REQUEST_TIMEOUT_MS = 8000;

export interface ArpEntry {
  ip: string;
  mac: string;
  hostname: string | null;
  intf: string | null;
  expired: boolean;
  permanent: boolean;
}

export interface DhcpLeaseEntry {
  ip: string;
  mac: string;
  hostname: string | null;
  type: string;
}

function authHeader(settings: Pick<AppSettings, 'opnsenseUsername' | 'opnsensePassword'>): string {
  return `Basic ${Buffer.from(`${settings.opnsenseUsername}:${settings.opnsensePassword}`).toString('base64')}`;
}

/**
 * Normalize the response of `/api/diagnostics/interface/getArp` (an array of
 * entries on current OPNsense). Unknown/malformed entries are skipped.
 */
export function parseArpEntries(data: unknown): ArpEntry[] {
  const rows = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as any).response)
      ? (data as any).response
      : [];
  const entries: ArpEntry[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const raw = row as Record<string, unknown>;
    const ip = normalizeIp(typeof raw.ip === 'string' ? raw.ip : undefined);
    const mac = normalizeMac(typeof raw.mac === 'string' ? raw.mac : undefined);
    if (!ip || !mac) continue;
    entries.push({
      ip,
      mac,
      hostname:
        typeof raw.hostname === 'string' && raw.hostname.trim() && raw.hostname.trim() !== '?'
          ? raw.hostname.trim()
          : null,
      intf: typeof raw.intf === 'string' ? raw.intf : null,
      expired: raw.expired === true,
      permanent: raw.permanent === true,
    });
  }
  return entries;
}

/** Find the MAC for an exact IPv4 address in an ARP table (expired rows ignored). */
export function findMacForIp(entries: ArpEntry[], ip: string): string | null {
  const target = normalizeIp(ip);
  if (!target) return null;
  const matches = entries.filter((e) => !e.expired && e.ip === target);
  if (matches.length === 0) return null;
  const preferred = matches.find((e) => e.permanent) ?? matches[0];
  return preferred.mac;
}

/** Normalize rows from OPNsense `/api/dhcpv4/leases/searchLease`. */
export function parseDhcpLeases(data: unknown): DhcpLeaseEntry[] {
  const rows = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as any).rows)
      ? (data as any).rows
      : [];
  const entries: DhcpLeaseEntry[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const raw = row as Record<string, unknown>;
    const ip = normalizeIp(typeof raw.address === 'string' ? raw.address : undefined);
    const mac = normalizeMac(typeof raw.mac === 'string' ? raw.mac : undefined);
    if (!ip || !mac) continue;
    entries.push({
      ip,
      mac,
      hostname:
        typeof raw.hostname === 'string' && raw.hostname.trim() ? raw.hostname.trim() : null,
      type: typeof raw.type === 'string' ? raw.type : '',
    });
  }
  return entries;
}

export class OpnsenseClient {
  private baseUrl = '';
  private username = '';
  private password = '';

  async init(overrides: Partial<AppSettings> = {}): Promise<void> {
    const s = { ...(await getSettings()), ...overrides };
    this.baseUrl = normalizeOpnsenseBaseUrl(s.opnsenseUrl);
    this.username = s.opnsenseUsername;
    this.password = s.opnsensePassword;
  }

  async ping(overrides: Partial<AppSettings> = {}): Promise<boolean> {
    try {
      await this.init(overrides);
      await axios.get(`${this.baseUrl}${OPNSENSE_PING_PATH}`, {
        headers: { Authorization: authHeader({ opnsenseUsername: this.username, opnsensePassword: this.password }) },
        timeout: REQUEST_TIMEOUT_MS,
        // Never follow OPNsense's login-page redirect (302 -> 200 HTML) as a success.
        maxRedirects: 0,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Read the IPv4 ARP table. Requires the OPNsense API key to have the
   * "Diagnostics: ARP Table" privilege.
   */
  async getArp(overrides: Partial<AppSettings> = {}): Promise<ArpEntry[]> {
    await this.init(overrides);
    const res = await axios.get(`${this.baseUrl}/api/diagnostics/interface/getArp`, {
      headers: { Authorization: authHeader({ opnsenseUsername: this.username, opnsensePassword: this.password }) },
      timeout: REQUEST_TIMEOUT_MS,
      maxRedirects: 0,
    });
    return parseArpEntries(res.data);
  }

  /** Read ISC DHCPv4 leases and static mappings (read-only). */
  async getDhcpLeases(overrides: Partial<AppSettings> = {}): Promise<DhcpLeaseEntry[]> {
    await this.init(overrides);
    const res = await axios.get(`${this.baseUrl}/api/dhcpv4/leases/searchLease`, {
      headers: { Authorization: authHeader({ opnsenseUsername: this.username, opnsensePassword: this.password }) },
      timeout: REQUEST_TIMEOUT_MS,
      maxRedirects: 0,
    });
    return parseDhcpLeases(res.data);
  }
}
