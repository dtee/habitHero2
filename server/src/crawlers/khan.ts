/**
 * Khan Academy crawler — per-account authenticated session (not a global file).
 * Intercepts the ActivitySessionsV2Query GraphQL response on the profile
 * progress page; returns exercise sessions for the runner to bucket by course.
 *
 * Session fields used: id (dedupe key), title/subtitle (course mapping),
 * eventTimestamp (watermark delta), activityKind.id ('Exercise'), correctCount.
 */
import { getBrowser } from '../services/browser.js';
import { parseKhanCookies } from '../services/userAccounts.js';
import { localDateString } from './util.js';
import type {
  AccountCheckContext,
  AccountCheckResult,
  ProviderAdapter,
  WatermarkState,
} from './types.js';

export interface ExerciseSession {
  id: string;
  title: string;
  subtitle?: string;
  timestamp: string;
  kind: string;
  correctCount?: number;
}

export interface KhanCrawlResult {
  sessions: ExerciseSession[];
  cookies: Array<Record<string, unknown>>;
}

export class KhanCrawler {
  constructor(private cookies: Array<Record<string, unknown>>) {}

  async getExerciseSessions(): Promise<KhanCrawlResult> {
    const browser = await getBrowser();
    const context = await browser.newContext();
    const page = await context.newPage();

    const sessions: ExerciseSession[] = [];
    const pending: Array<Promise<void>> = [];

    // Intercept the GraphQL activity response
    page.on('response', (response) => {
      if (!response.url().includes('/api/internal/graphql/ActivitySessionsV2Query')) return;
      pending.push(
        (async () => {
          try {
            const json = await response.json();
            const activities = json?.data?.user?.activityLogV2?.activitySessions?.sessions ?? [];
            for (const s of activities) {
              sessions.push({
                id: s.id,
                title: s.title ?? '',
                subtitle: s.subtitle ?? undefined,
                timestamp: s.eventTimestamp,
                kind: s.activityKind?.id ?? 'Unknown',
                correctCount: s.correctCount ?? undefined,
              });
            }
          } catch {
            // parse error — skip this response
          }
        })()
      );
    });

    try {
      try {
        await context.addCookies(
          this.cookies as unknown as Parameters<typeof context.addCookies>[0]
        );
      } catch {
        throw new Error('Khan Academy session cookies are invalid');
      }

      await page.goto('https://www.khanacademy.org/profile/me/progress', { waitUntil: 'networkidle' });

      // Check if redirected to login
      const isLogin =
        page.url().includes('/login') ||
        (await page.locator('input[name="username"]').isVisible().catch(() => false));
      if (isLogin) {
        throw new Error('Khan Academy session expired — re-login required');
      }

      // Wait for activity data to load (paginate a few times)
      await page.waitForTimeout(1500);
      for (let i = 0; i < 3; i++) {
        const nextBtn = page.locator(
          '[data-testid="activity-log-content"] button[role="button"]:has-text("Next")'
        );
        if (await nextBtn.isVisible().catch(() => false)) {
          await nextBtn.click();
          await page.waitForTimeout(1500);
          await page.waitForLoadState('networkidle');
        }
      }
      await page.waitForTimeout(500);
      await Promise.all(pending);

      const cookies = await context.cookies();
      return {
        sessions: sessions.filter((s) => s.kind === 'Exercise'),
        cookies: cookies as unknown as Array<Record<string, unknown>>,
      };
    } finally {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    }
  }
}

/**
 * Map a Khan Academy session to a work type course via keyword matching
 * on title/subtitle. Course keys: khan_fractions, khan_mult_div, khan_word_problems.
 * Admin can adjust mappings in /admin/rules if Khan renames courses.
 */
export function matchesCourse(session: { title: string; subtitle?: string }, courseKey: string): boolean {
  const text = `${session.title} ${session.subtitle ?? ''}`.toLowerCase();
  switch (courseKey) {
    case 'khan_fractions':
      return /fraction|decimal|percent/.test(text);
    case 'khan_mult_div':
      return /multiplic|multipl|divid|divisio|division/.test(text);
    case 'khan_word_problems':
      return /word problem|mixed|application/.test(text);
    default:
      return false;
  }
}

/** Filter a course's sessions to today's new work after this account's watermark. */
export function selectNewKhanSessions(
  sessions: ExerciseSession[],
  watermark: WatermarkState | null,
  today: string,
  timezone: string
): ExerciseSession[] {
  const after = watermark ? new Date(watermark.lastSyncedAt).getTime() : null;
  return sessions.filter((session) => {
    const ts = new Date(session.timestamp);
    if (Number.isNaN(ts.getTime())) return false;
    if (localDateString(ts, timezone) !== today) return false;
    if (after !== null && ts.getTime() <= after) return false;
    return true;
  });
}

export const khanAcademyAdapter: ProviderAdapter = {
  provider: 'khan_academy',
  label: 'Khan Academy',
  supportsWorkType: (automationKey) => automationKey.startsWith('khan_'),
  async checkAccount(context: AccountCheckContext): Promise<AccountCheckResult> {
    const khanWorkTypes = context.workTypes.filter((w) => w.automation_key.startsWith('khan_'));
    if (!khanWorkTypes.length) return { items: [] };

    const accountLabel = context.account.label || context.account.identifier;
    if (!context.account.secret) {
      throw new Error(`No Khan Academy session configured for ${accountLabel}`);
    }

    const cookies = parseKhanCookies(context.account.secret);
    if (!cookies) {
      throw new Error(`Khan Academy session cookies are invalid for ${accountLabel} — update them in Admin → Users`);
    }

    let crawl: KhanCrawlResult;
    try {
      crawl = await new KhanCrawler(cookies).getExerciseSessions();
    } catch (err) {
      const message = (err as Error).message || 'Khan Academy check failed';
      if (/expired|re-?login|login/i.test(message)) {
        throw new Error(`Khan Academy session expired for ${accountLabel} — update session cookies in Admin → Users`);
      }
      throw new Error(`Khan Academy check failed for ${accountLabel}: ${message}`);
    }

    const now = new Date();
    const today = localDateString(now, context.timezone);

    // Deduplicate intercepted sessions by id (pagination can repeat entries).
    const uniqueSessions = new Map<string, ExerciseSession>();
    for (const session of crawl.sessions) uniqueSessions.set(session.id, session);
    const sessions = [...uniqueSessions.values()];

    const items: AccountCheckResult['items'] = [];
    for (const workType of khanWorkTypes) {
      const courseSessions = sessions.filter((s) => matchesCourse(s, workType.automation_key));
      const watermark = context.watermarks.get(workType.id) ?? null;
      const newSessions = selectNewKhanSessions(courseSessions, watermark, today, context.timezone);
      if (!newSessions.length) continue;

      const newestMs = Math.max(...newSessions.map((s) => new Date(s.timestamp).getTime()));
      items.push({
        workTypeId: workType.id,
        units: newSessions.length,
        evidence: {
          courseKey: workType.automation_key,
          sessions: newSessions.map((s) => ({
            id: s.id,
            title: s.title,
            subtitle: s.subtitle,
            timestamp: s.timestamp,
          })),
        },
        nextWatermark: {
          lastSyncedAt: new Date(newestMs),
          lastCounter: 0,
          syncedDay: today,
        },
      });
    }

    const refreshedSecret =
      crawl.cookies.length > 0 && JSON.stringify(crawl.cookies) !== JSON.stringify(cookies)
        ? JSON.stringify(crawl.cookies)
        : undefined;

    return { items, refreshedSecret };
  },
};
