/**
 * Keybr crawler — ported from old repo's keybrCrawler.js + keybrSite.js.
 * Scrapes "Time: HH:MM:SS" from the profile page; returns today's cumulative seconds.
 * The runner computes deltas against the watermark (never awards totals).
 */
import { getBrowser } from '../services/browser.js';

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
