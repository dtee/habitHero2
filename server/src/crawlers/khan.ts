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
import { isEarningActivityTime, localDateString } from './util.js';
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
    // Khan Academy serves a "Client Challenge" page to the default headless
    // profile. A normal Chrome user agent, viewport and locale let the
    // challenge script resolve so the real progress page loads.
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 800 },
      locale: 'en-US',
      extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
    });
    const page = await context.newPage();

    const sessions: ExerciseSession[] = [];
    const pending: Array<Promise<void>> = [];
    let firstActivityResolved = false;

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
          } finally {
            firstActivityResolved = true;
          }
        })()
      );
    });

    try {
      let addedCookies = 0;
      for (const cookie of this.cookies) {
        try {
          await context.addCookies([cookie] as unknown as Parameters<typeof context.addCookies>[0]);
          addedCookies += 1;
        } catch (err) {
          // Some exported cookies (for example __Host- prefixed ones with a
          // domain) are rejected by Chromium. Skip the bad cookie instead of
          // failing the whole session.
          console.warn(
            `Skipping invalid Khan Academy cookie ${String(cookie.name)}: ${
              (err as Error).message.split('\n')[0]
            }`
          );
        }
      }
      if (addedCookies === 0) {
        throw new Error('Khan Academy session cookies are invalid');
      }

      await page.goto('https://www.khanacademy.org/profile/me/progress', {
        waitUntil: 'domcontentloaded',
        timeout: 45_000,
      });

      // Wait for the activity response (or a login redirect). The bot
      // challenge page usually resolves on its own within a few seconds.
      const deadline = Date.now() + 30_000;
      while (!firstActivityResolved && Date.now() < deadline) {
        const isLogin =
          page.url().includes('/login') ||
          (await page.locator('input[name="username"]').isVisible().catch(() => false));
        if (isLogin) {
          throw new Error('Khan Academy session expired — re-login required');
        }
        await page.waitForTimeout(500);
      }
      if (!firstActivityResolved) {
        const isLogin =
          page.url().includes('/login') ||
          (await page.locator('input[name="username"]').isVisible().catch(() => false));
        if (isLogin) {
          throw new Error('Khan Academy session expired — re-login required');
        }
        throw new Error('Khan Academy activity data did not load');
      }

      // Paginate a few times to gather more of today's sessions.
      for (let i = 0; i < 3; i++) {
        const nextBtn = page.locator(
          '[data-testid="activity-log-content"] button[role="button"]:has-text("Next")'
        );
        if (await nextBtn.isVisible().catch(() => false)) {
          await nextBtn.click();
          await page.waitForTimeout(1500);
        }
      }
      await page.waitForTimeout(500);
      await Promise.all(pending);

      const cookies = await context.cookies();
      return {
        sessions,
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
export function matchesCourse(
  session: { title: string; subtitle?: string; kind?: string },
  courseKey: string
): boolean {
  const text = `${session.title} ${session.subtitle ?? ''}`.toLowerCase();
  const kind = (session.kind ?? '').toLowerCase();
  switch (courseKey) {
    case 'khan_fractions':
      if (kind && kind !== 'exercise') return false;
      return /fraction|decimal|percent/.test(text);
    case 'khan_mult_div':
      if (kind && kind !== 'exercise') return false;
      return /multiplic|multipl|divid|divisio|division/.test(text);
    case 'khan_word_problems':
      if (kind && kind !== 'exercise') return false;
      return /word problem|mixed|application/.test(text);
    case 'khan_programming':
      return kind === 'programming';
    case 'khan_learning':
      return kind === 'talkthrough' || kind === 'video' || kind === 'article';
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
    if (!isEarningActivityTime(ts, timezone)) return false;
    if (after !== null && ts.getTime() <= after) return false;
    return true;
  });
}

/** Display attributes for one course's newly synced sessions. */
export function summarizeKhanCourse(
  workTypeName: string,
  newSessions: ExerciseSession[]
): Record<string, string | number> {
  const correctToday = newSessions.reduce(
    (sum, s) => sum + (typeof s.correctCount === 'number' ? s.correctCount : 0),
    0
  );
  return {
    course: workTypeName,
    'new activities': newSessions.length,
    'correct today': correctToday,
  };
}

export const khanAcademyAdapter: ProviderAdapter = {
  provider: 'khan_academy',
  label: 'Khan Academy',
  identifierHint: 'Khan Academy profile URL or username',
  requiresSecret: true,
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

    const now = context.now ?? new Date();
    const today = localDateString(now, context.timezone);

    // Deduplicate intercepted sessions by id (pagination can repeat entries).
    const uniqueSessions = new Map<string, ExerciseSession>();
    for (const session of crawl.sessions) uniqueSessions.set(session.id, session);
    const sessions = [...uniqueSessions.values()];

    const items: AccountCheckResult['items'] = [];
    let deliveredExercises = 0;
    for (const workType of khanWorkTypes) {
      const courseSessions = sessions.filter((s) => matchesCourse(s, workType.automation_key));
      const watermark = context.watermarks.get(workType.id) ?? null;
      const newSessions = selectNewKhanSessions(courseSessions, watermark, today, context.timezone);
      if (!newSessions.length) continue;

      const newestMs = Math.max(...newSessions.map((s) => new Date(s.timestamp).getTime()));
      deliveredExercises += newSessions.length;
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
            kind: s.kind,
            correctCount: s.correctCount,
          })),
        },
        nextWatermark: {
          lastSyncedAt: new Date(newestMs),
          lastCounter: 0,
          syncedDay: today,
        },
        attributes: summarizeKhanCourse(workType.name, newSessions),
      });
    }

    const refreshedSecret =
      crawl.cookies.length > 0 && JSON.stringify(crawl.cookies) !== JSON.stringify(cookies)
        ? JSON.stringify(crawl.cookies)
        : undefined;

    const totalSessionsToday = sessions.filter((s) => {
      const ts = new Date(s.timestamp);
      return !Number.isNaN(ts.getTime()) && localDateString(ts, context.timezone) === today;
    }).length;
    return {
      items,
      attributes: {
        'activity sessions today': totalSessionsToday,
        'new activities synced': deliveredExercises,
      },
      refreshedSecret,
    };
  },
};
