/**
 * AdGuard Home client — settings-driven (no hardcoded URLs or rules).
 *
 * Auth: HTTP Basic (adguard.username / adguard.password in settings).
 * Rules: built by enforcement/ruleBuilder (see ruleBuilder.ts).
 * Clients: Habit Hero manages persistent clients named `hh-...` only.
 */
import axios from 'axios';
import { getSettings, type AppSettings } from './settings.js';
import { normalizeAdGuardBaseUrl } from './integrationUrls.js';

const REQUEST_TIMEOUT_MS = 8000;

function errorDetail(err: unknown): string {
  const e = err as any;
  const data = e?.response?.data;
  if (typeof data === 'string' && data.trim()) return data.trim();
  if (data && typeof data === 'object' && typeof data.message === 'string' && data.message.trim()) {
    return data.message.trim();
  }
  return e?.message ?? String(err);
}

export interface AdGuardClientRecord {
  name: string;
  ids: string[];
  tags?: string[];
  use_global_settings?: boolean;
  [key: string]: unknown;
}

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

  async getClients(): Promise<AdGuardClientRecord[]> {
    await this.init();
    let res;
    try {
      res = await axios.get(`${this.baseUrl}/control/clients`, {
        headers: { Authorization: this.authHeader },
        timeout: REQUEST_TIMEOUT_MS,
      });
    } catch (err) {
      throw new Error(errorDetail(err));
    }
    const clients = res.data?.clients;
    return Array.isArray(clients) ? (clients as AdGuardClientRecord[]) : [];
  }

  async addClient(client: AdGuardClientRecord): Promise<void> {
    await this.init();
    try {
      await axios.post(`${this.baseUrl}/control/clients/add`, client, {
        headers: {
          'Content-Type': 'application/json',
          Authorization: this.authHeader,
        },
        timeout: REQUEST_TIMEOUT_MS,
      });
    } catch (err) {
      throw new Error(errorDetail(err));
    }
  }

  async updateClient(name: string, data: AdGuardClientRecord): Promise<void> {
    await this.init();
    try {
      await axios.post(
        `${this.baseUrl}/control/clients/update`,
        { name, data },
        {
          headers: {
            'Content-Type': 'application/json',
            Authorization: this.authHeader,
          },
          timeout: REQUEST_TIMEOUT_MS,
        }
      );
    } catch (err) {
      throw new Error(errorDetail(err));
    }
  }

  async deleteClient(name: string): Promise<void> {
    await this.init();
    try {
      await axios.post(
        `${this.baseUrl}/control/clients/delete`,
        { name },
        {
          headers: {
            'Content-Type': 'application/json',
            Authorization: this.authHeader,
          },
          timeout: REQUEST_TIMEOUT_MS,
        }
      );
    } catch (err) {
      throw new Error(errorDetail(err));
    }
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
