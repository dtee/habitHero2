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

export interface KeybrStats {
  seconds: number;
  lessons: number | null;
}

/** Format seconds as H:MM:SS for display. */
export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const seconds = s % 60;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Parse the stats texts scraped from a Keybr profile page.
 * Time is required; lessons is optional (null when not present/parseable).
 */
export function parseKeybrStats(statsTexts: string[]): KeybrStats {
  const joined = statsTexts.join(' ');
  const timeMatch = joined.match(/Time\s*:\s*([\d:]+)/i);
  if (!timeMatch) throw new Error('Could not parse Time from Keybr stats');
  const parts = timeMatch[1].split(':').map(Number);
  if (!parts.length || parts.some((p) => !Number.isFinite(p))) {
    throw new Error('Could not parse Time from Keybr stats');
  }
  let seconds = 0;
  if (parts.length === 3) seconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
  else if (parts.length === 2) seconds = parts[0] * 60 + parts[1];
  else seconds = parts[0];

  let lessons: number | null = null;
  const lessonMatch = joined.match(/Lessons?\s*:?\s*(\d+)/i) ?? joined.match(/(\d+)\s+lessons?/i);
  if (lessonMatch) {
    const n = Number(lessonMatch[1]);
    if (Number.isFinite(n)) lessons = n;
  }
  return { seconds, lessons };
}

export class KeybrCrawler {
  constructor(private profileUrl: string) {}

  async getTodayStats(): Promise<KeybrStats> {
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

      return parseKeybrStats(statsTexts);
    } finally {
      await browser.close();
    }
  }

  async getTodaySeconds(): Promise<number> {
    return (await this.getTodayStats()).seconds;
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
  const deltaMinutes = Math.floor(deltaSeconds / 60);
  if (deltaMinutes <= 0) {
    return { deltaMinutes: 0, baselineSeconds, nextWatermark: null };
  }
  return {
    deltaMinutes,
    baselineSeconds,
    nextWatermark: {
      lastSyncedAt: now,
      // Advance only by whole minutes so leftover seconds carry to the next sync.
      lastCounter: baselineSeconds + deltaMinutes * 60,
      syncedDay: today,
    },
  };
}

export const keybrAdapter: ProviderAdapter = {
  provider: 'keybr',
  label: 'Keybr',
  identifierHint: 'Keybr profile URL (https://keybr.com/profile/...)',
  requiresSecret: false,
  supportsWorkType: (automationKey) => automationKey === 'keybr',
  async checkAccount(context: AccountCheckContext): Promise<AccountCheckResult> {
    const workType = context.workTypes.find((w) => w.automation_key === 'keybr');
    if (!workType) return { items: [] };

    const crawler = new KeybrCrawler(context.account.identifier);
    const stats = await crawler.getTodayStats();
    const currentSeconds = stats.seconds;
    const now = new Date();
    const today = localDateString(now, context.timezone);
    const watermark = context.watermarks.get(workType.id) ?? null;
    const delta = computeKeybrDelta(currentSeconds, watermark, today, now);
    const accountAttributes: Record<string, string | number> = {
      'time today': formatDuration(currentSeconds),
      lessons: stats.lessons ?? 'unknown',
    };
    if (!delta.nextWatermark) return { items: [], attributes: accountAttributes };

    return {
      attributes: accountAttributes,
      items: [
        {
          workTypeId: workType.id,
          units: delta.deltaMinutes,
          evidence: {
            profileUrl: context.account.identifier,
            keybrSeconds: currentSeconds,
            keybrLessons: stats.lessons,
            baselineSeconds: delta.baselineSeconds,
            deltaMinutes: delta.deltaMinutes,
          },
          nextWatermark: delta.nextWatermark,
          attributes: {
            'time today': formatDuration(currentSeconds),
            lessons: stats.lessons ?? 'unknown',
            'minutes earned': delta.deltaMinutes,
          },
        },
      ],
    };
  },
};
