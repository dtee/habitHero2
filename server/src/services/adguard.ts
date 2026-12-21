/**
 * AdGuard Home client — ported from the old repo's adGuardService.js /
 * adGuardCustomService.js, but settings-driven (no hardcoded URLs or rules).
 *
 * Auth: HTTP Basic (adguard.username / adguard.password in settings).
 * The old repo's Playwright-login + agh_session-cookie flow is NOT needed:
 * AdGuard Home's /control/* API accepts Basic auth directly.
 * Rules: built by ruleBuilder (see enforcement/ruleBuilder.ts).
 */
import axios from 'axios';
import { getSettings, type AppSettings } from './settings.js';
import { normalizeAdGuardBaseUrl } from './integrationUrls.js';

const REQUEST_TIMEOUT_MS = 8000;

export class AdGuardClient {
  private baseUrl = '';
  private username = '';
  private password = '';
  private authHeader = '';

  async init(overrides: Partial<AppSettings> = {}): Promise<void> {
    const s = { ...(await getSettings()), ...overrides };
    this.baseUrl = normalizeAdGuardBaseUrl(s.adguardUrl);
    this.username = s.adguardUsername;
    this.password = s.adguardPassword;
    this.authHeader = `Basic ${Buffer.from(`${this.username}:${this.password}`).toString('base64')}`;
  }

  async getUserRules(): Promise<string[]> {
    await this.init();
    const res = await axios.get(`${this.baseUrl}/control/filtering/status`, {
      headers: { Authorization: this.authHeader },
      timeout: REQUEST_TIMEOUT_MS,
    });
    return res.data?.user_rules ?? [];
  }

  async setRules(rules: string[]): Promise<void> {
    await this.init();
    await axios.post(
      `${this.baseUrl}/control/filtering/set_rules`,
      { rules },
      {
        headers: {
          'Content-Type': 'application/json',
          Authorization: this.authHeader,
        },
        timeout: REQUEST_TIMEOUT_MS,
      }
    );
  }

  async ping(overrides: Partial<AppSettings> = {}): Promise<boolean> {
    try {
      await this.init(overrides);
      await axios.get(`${this.baseUrl}/control/status`, {
        headers: { Authorization: this.authHeader },
        timeout: REQUEST_TIMEOUT_MS,
      });
      return true;
    } catch {
      return false;
    }
  }
}
