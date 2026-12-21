/**
 * OPNsense client — MVP scope is connectivity check + status only.
 * (DNS NAT redirect and DoT/QUIC blocks are static OPNsense config
 * already in place; firewall-alias toggles are post-MVP.)
 */
import axios from 'axios';
import { getSettings, type AppSettings } from './settings.js';
import { normalizeOpnsenseBaseUrl, OPNSENSE_PING_PATH } from './integrationUrls.js';

const REQUEST_TIMEOUT_MS = 8000;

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
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.username}:${this.password}`).toString('base64')}`,
        },
        timeout: REQUEST_TIMEOUT_MS,
        // Never follow OPNsense's login-page redirect (302 -> 200 HTML) as a success.
        maxRedirects: 0,
      });
      return true;
    } catch {
      return false;
    }
  }
}
