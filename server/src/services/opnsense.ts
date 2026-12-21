/**
 * OPNsense client — MVP scope is connectivity check + status only.
 * (DNS NAT redirect and DoT/QUIC blocks are static OPNsense config
 * already in place; firewall-alias toggles are post-MVP.)
 */
import axios from 'axios';
import { getSettings } from './settings.js';

export class OpnsenseClient {
  private baseUrl = '';
  private username = '';
  private password = '';

  async init(): Promise<void> {
    const s = await getSettings();
    this.baseUrl = s.opnsenseUrl;
    this.username = s.opnsenseUsername;
    this.password = s.opnsensePassword;
  }

  async ping(): Promise<boolean> {
    try {
      await this.init();
      await axios.get(`${this.baseUrl}/api/core/version`, {
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.username}:${this.password}`).toString('base64')}`,
        },
        timeout: 5000,
      });
      return true;
    } catch {
      return false;
    }
  }
}
