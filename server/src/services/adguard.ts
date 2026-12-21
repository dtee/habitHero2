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
import { getSettings } from './settings.js';

export class AdGuardClient {
  private baseUrl = '';
  private username = '';
  private password = '';
  private authHeader = '';

  async init(): Promise<void> {
    const s = await getSettings();
    this.baseUrl = s.adguardUrl.replace(/\/control\/?$/, '');
    this.username = s.adguardUsername;
    this.password = s.adguardPassword;
    this.authHeader = `Basic ${Buffer.from(`${this.username}:${this.password}`).toString('base64')}`;
  }

  async getUserRules(): Promise<string[]> {
    await this.init();
    const res = await axios.get(`${this.baseUrl}/control/filtering/status`, {
      headers: { Authorization: this.authHeader },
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
      }
    );
  }

  async ping(): Promise<boolean> {
    try {
      await this.init();
      await axios.get(`${this.baseUrl}/control/status`, {
        headers: { Authorization: this.authHeader },
      });
      return true;
    } catch {
      return false;
    }
  }
}
