/**
 * Keybr crawler — ported from old repo's keybrCrawler.js + keybrSite.js.
 * Scrapes "Time: HH:MM:SS" from the profile page; returns today's cumulative seconds.
 * The runner computes deltas against the watermark (never awards totals).
 */
import { getBrowser } from '../services/browser.js';
import { localDateString, normalizeDateOnly } from './util.js';
import type {
  AccountCheckContext,
  AccountCheckResult,
  ProviderAdapter,
  WatermarkState,
} from './types.js';

export class KeybrCrawler {
  constructor(private profileUrl: string) {}

  async getTodaySeconds(): Promise<number> {
    const browser = await getBrowser();
    const page = await browser.newPage();
    try {
      await page.goto(this.profileUrl, { waitUntil: 'networkidle' });
      await page.waitForSelector('h2');
      const timeLabels = await page.locator('span:has-text("Time:")').all();
      if (!timeLabels.length) throw new Error('No "Time:" labels found on Keybr profile');

      const statsTexts: string[] = [];
      for (let i = 0; i < timeLabels.length; i++) {
        const textContent = await timeLabels[i].locator('..').textContent();
        if (textContent?.includes('Lessons')) {
          statsTexts.push(textContent);
        }
      }
      if (!statsTexts.length) throw new Error('No "Time:" + "Lessons" stats found');

      // Parse "Time:HH:MM:SS" from the stats text
      const timeMatch = statsTexts.join(' ').match(/Time:([\d:]+)/);
      if (!timeMatch) throw new Error('Could not parse Time from Keybr stats');
      const [hours, minutes, seconds] = timeMatch[1].split(':').map(Number);
      return hours * 3600 + minutes * 60 + seconds;
    } finally {
      await browser.close();
    }
  }
}

/**
 * Pure delta calculation for one Keybr account.
 * Baseline resets when the stored watermark is from a previous day.
 */
export function computeKeybrDelta(
  currentSeconds: number,
  watermark: WatermarkState | null,
  today: string,
  now: Date
): {
  deltaMinutes: number;
  baselineSeconds: number;
  nextWatermark: WatermarkState | null;
} {
  const baselineSeconds =
    watermark && normalizeDateOnly(watermark.syncedDay) === today ? watermark.lastCounter : 0;
  const deltaSeconds = Math.max(0, currentSeconds - baselineSeconds);
  const deltaMinutes = Math.round(deltaSeconds / 60);
  if (deltaMinutes <= 0) {
    return { deltaMinutes: 0, baselineSeconds, nextWatermark: null };
  }
  return {
    deltaMinutes,
    baselineSeconds,
    nextWatermark: {
      lastSyncedAt: now,
      lastCounter: currentSeconds,
      syncedDay: today,
    },
  };
}

export const keybrAdapter: ProviderAdapter = {
  provider: 'keybr',
  label: 'Keybr',
  supportsWorkType: (automationKey) => automationKey === 'keybr',
  async checkAccount(context: AccountCheckContext): Promise<AccountCheckResult> {
    const workType = context.workTypes.find((w) => w.automation_key === 'keybr');
    if (!workType) return { items: [] };

    const crawler = new KeybrCrawler(context.account.identifier);
    const currentSeconds = await crawler.getTodaySeconds();
    const now = new Date();
    const today = localDateString(now, context.timezone);
    const watermark = context.watermarks.get(workType.id) ?? null;
    const delta = computeKeybrDelta(currentSeconds, watermark, today, now);
    if (!delta.nextWatermark) return { items: [] };

    return {
      items: [
        {
          workTypeId: workType.id,
          units: delta.deltaMinutes,
          evidence: {
            profileUrl: context.account.identifier,
            keybrSeconds: currentSeconds,
            baselineSeconds: delta.baselineSeconds,
            deltaMinutes: delta.deltaMinutes,
          },
          nextWatermark: delta.nextWatermark,
        },
      ],
    };
  },
};
