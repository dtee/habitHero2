/**
 * Shared Playwright browser provider — mirrors the old repo's
 * getPlayWrightBrowser(): Browserless WSS when configured, local
 * chromium otherwise.
 */
import { chromium } from 'playwright';
import { getSettings } from './settings.js';

export async function getBrowser(): Promise<import('playwright').Browser> {
  const settings = await getSettings();
  const wssUrl = settings.browserlessUrl || process.env.WSS_BROWSERLESS_URL || '';
  if (wssUrl) {
    try {
      return await chromium.connectOverCDP(wssUrl);
    } catch (err) {
      // Browserless unreachable — fall back to local chromium
      console.warn(`Browserless connect failed (${(err as Error).message}); falling back to local chromium`);
    }
  }
  return chromium.launch({ headless: true });
}
