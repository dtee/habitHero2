/**
 * Khan Academy crawler — ported from old repo's khanAcademyCrawler.js.
 * Intercepts the ActivitySessionsV2Query GraphQL response on the profile
 * progress page; returns exercise sessions for the runner to bucket by course.
 *
 * Session fields used: id (dedupe key), title/subtitle (course mapping),
 * eventTimestamp (watermark delta), activityKind.id ('Exercise'), correctCount.
 */
import { getBrowser } from '../services/browser.js';
import fs from 'fs/promises';
import path from 'path';

export interface ExerciseSession {
  id: string;
  title: string;
  subtitle?: string;
  timestamp: string;
  kind: string;
  correctCount?: number;
}

const COOKIE_FILE = path.join(process.cwd(), 'data', 'khan-cookies.json');

export class KhanCrawler {
  constructor() {}

  async getExerciseSessions(): Promise<ExerciseSession[]> {
    const browser = await getBrowser();
    const context = await browser.newContext();
    const page = await context.newPage();

    const sessions: ExerciseSession[] = [];

    // Intercept the GraphQL activity response
    page.on('response', async (response) => {
      const url = response.url();
      if (url.includes('/api/internal/graphql/ActivitySessionsV2Query')) {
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
      }
    });

    // Load saved cookies if they exist
    try {
      const cookies = JSON.parse(await fs.readFile(COOKIE_FILE, 'utf8'));
      await context.addCookies(cookies);
    } catch {
      // No cookies — will need login
    }

    await page.goto('https://www.khanacademy.org/profile/me/progress', { waitUntil: 'networkidle' });

    // Check if redirected to login
    const isLogin = await page.locator('input[name="username"]').isVisible().catch(() => false);
    if (isLogin) {
      throw new Error('Khan Academy session expired — re-login required');
    }

    // Wait for activity data to load (paginate a few times)
    await page.waitForTimeout(1500);
    for (let i = 0; i < 3; i++) {
      const nextBtn = page.locator('[data-testid="activity-log-content"] button[role="button"]:has-text("Next")');
      if (await nextBtn.isVisible().catch(() => false)) {
        await nextBtn.click();
        await page.waitForTimeout(1500);
        await page.waitForLoadState('networkidle');
      }
    }

    // Save cookies for next run
    try {
      await fs.mkdir(path.dirname(COOKIE_FILE), { recursive: true });
      await fs.writeFile(COOKIE_FILE, JSON.stringify(await context.cookies()), 'utf8');
    } catch {
      // Non-critical
    }

    await browser.close();

    // Filter to Exercise sessions only (Videos/Articles don't earn credits)
    return sessions.filter((s) => s.kind === 'Exercise');
  }
}
