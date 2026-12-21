/**
 * Auto-check runner — orchestrates crawlers + watermark-delta engine.
 * Per ui-flows.md §3: award the DELTA since last sync, never the total.
 *
 * Flow per work type with automation_key:
 *   1. Read provider_watermarks row (last_synced_at, last_counter, synced_day)
 *   2. Crawler fetches current provider state
 *   3. Delta = current - watermark (Keybr: cumulative seconds with midnight guard)
 *   4. Credits = delta × credit_per_unit, clamped by remaining daily cap
 *   5. Insert work_submissions (source=AUTO_SCRIPT, status per auto_approve)
 *   6. Advance watermark; write automation_runs summary
 */
import { query, one, many } from '../db/pool.js';
import { appendLedger, computeCredits } from '../services/credit.js';
import { getSettings } from '../services/settings.js';
import { KeybrCrawler } from './keybr.js';
import { KhanCrawler } from './khan.js';

export interface RunResult {
  runId: string;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  creditsAwarded: number;
  providers: Array<{
    key: string;
    status: 'ok' | 'error';
    credits: number;
    units: number;
    error?: string;
  }>;
}

export async function runAutoCheck(userId: string, trigger: 'KID_BUTTON' | 'SCHEDULE'): Promise<RunResult> {
  const runId = await query<{ id: string }>(
    `INSERT INTO automation_runs (trigger, status) VALUES ($1, 'RUNNING') RETURNING id`,
    [trigger]
  );
  const runRecordId = runId.rows[0].id;

  const settings = await getSettings();
  const workTypes = await many<{ id: string; name: string; automation_key: string; credit_per_unit: number; daily_cap_units: string | null; auto_approve: boolean; verification_mode: string }>(
    `SELECT id, name, automation_key, credit_per_unit, daily_cap_units, auto_approve, verification_mode
     FROM work_types
     WHERE is_active = true AND automation_key IS NOT NULL
     ORDER BY automation_key`
  );

  const providers: RunResult['providers'] = [];
  let totalCredits = 0;
  let anyError = false;

  // --- Keybr ---
  const keybrTypes = workTypes.filter((w) => w.automation_key === 'keybr');
  const keybrLink = keybrTypes.length > 0
    ? await one<{ url: string }>(
        `SELECT url FROM user_links WHERE user_id = $1 AND provider = 'keybr'`,
        [userId]
      )
    : undefined;
  for (const wt of keybrTypes) {
    try {
      if (!keybrLink?.url) throw new Error('No Keybr profile link configured for this user');
      const wm = await one<{ last_synced_at: Date; last_counter: number; synced_day: string }>(
        `SELECT last_synced_at, last_counter, synced_day FROM provider_watermarks WHERE work_type_id = $1`,
        [wt.id]
      );
      const crawler = new KeybrCrawler(keybrLink.url);
      const currentSeconds = await crawler.getTodaySeconds();
      const today = new Date().toISOString().slice(0, 10);
      // Midnight guard: if synced_day != today, reset counter (Keybr resets daily)
      const baseline = wm && wm.synced_day === today ? wm.last_counter : 0;
      const deltaSeconds = Math.max(0, currentSeconds - baseline);
      const deltaMinutes = Math.round(deltaSeconds / 60);
      if (deltaMinutes <= 0) {
        providers.push({ key: 'keybr', status: 'ok', credits: 0, units: 0 });
      } else {
        const result = await computeCredits(wt.id, userId, deltaMinutes);
        await insertAutoSubmission(wt.id, userId, deltaMinutes, result.credits, wt.auto_approve, { keybrSeconds: currentSeconds, deltaMinutes });
        providers.push({ key: 'keybr', status: 'ok', credits: result.credits, units: deltaMinutes });
        totalCredits += result.credits;
        await query(
          `INSERT INTO provider_watermarks (work_type_id, last_synced_at, last_counter, synced_day, updated_at)
           VALUES ($1, now(), $2, $3, now())
           ON CONFLICT (work_type_id) DO UPDATE SET last_synced_at = now(), last_counter = $2, synced_day = $3, updated_at = now()`,
          [wt.id, currentSeconds, today]
        );
      }
    } catch (err: any) {
      anyError = true;
      providers.push({ key: 'keybr', status: 'error', credits: 0, units: 0, error: err.message });
    }
  }

  // --- Khan Academy (per course) ---
  const khanTypes = workTypes.filter((w) => w.automation_key.startsWith('khan_'));
  if (khanTypes.length > 0) {
    try {
      const crawler = new KhanCrawler();
      const sessions = await crawler.getExerciseSessions();
      const tz = settings.timezone;
      const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: tz });

      for (const wt of khanTypes) {
        const courseSessions = sessions.filter((s) => matchesCourse(s, wt.automation_key));
        const wm = await one<{ last_synced_at: Date }>(
          `SELECT last_synced_at FROM provider_watermarks WHERE work_type_id = $1`,
          [wt.id]
        );
        // Delta = sessions after watermark timestamp (never total)
        const newSessions = courseSessions.filter((s) => {
          const sessionDate = new Date(s.timestamp).toLocaleDateString('en-CA', { timeZone: tz });
          const afterWatermark = wm ? new Date(s.timestamp) > wm.last_synced_at : true;
          return sessionDate === todayStr && afterWatermark;
        });
        if (newSessions.length > 0) {
          const result = await computeCredits(wt.id, userId, newSessions.length);
          await insertAutoSubmission(wt.id, userId, newSessions.length, result.credits, wt.auto_approve, {
            sessions: newSessions.map((s) => ({ id: s.id, title: s.title })),
          });
          providers.push({ key: wt.automation_key, status: 'ok', credits: result.credits, units: newSessions.length });
          totalCredits += result.credits;
        } else {
          providers.push({ key: wt.automation_key, status: 'ok', credits: 0, units: 0 });
        }
        // Advance watermark to newest session timestamp (or now if none)
        const newest = newSessions.length > 0 ? new Date(Math.max(...newSessions.map((s) => new Date(s.timestamp).getTime()))) : new Date();
        await query(
          `INSERT INTO provider_watermarks (work_type_id, last_synced_at, last_counter, synced_day, updated_at)
           VALUES ($1, $2, 0, $3, now())
           ON CONFLICT (work_type_id) DO UPDATE SET last_synced_at = $2, updated_at = now()`,
          [wt.id, newest, todayStr]
        );
      }
    } catch (err: any) {
      anyError = true;
      providers.push({ key: 'khan_academy', status: 'error', credits: 0, units: 0, error: err.message });
    }
  }

  // Finalize run record
  const status = anyError ? (totalCredits > 0 ? 'PARTIAL' : 'FAILED') : 'SUCCESS';
  await query(
    `UPDATE automation_runs SET finished_at = now(), status = $1, summary_json = $2, credits_awarded = $3 WHERE id = $4`,
    [status, JSON.stringify({ providers }), totalCredits, runRecordId]
  );

  return { runId: runRecordId, status, creditsAwarded: totalCredits, providers };
}

async function insertAutoSubmission(
  workTypeId: string,
  userId: string,
  units: number,
  credits: number,
  autoApprove: boolean,
  evidence: Record<string, unknown>
): Promise<void> {
  const status = autoApprove ? 'APPROVED' : 'PENDING';
  const sub = await query<{ id: string }>(
    `INSERT INTO work_submissions (user_id, work_type_id, units_claimed, credits_calculated, source, status, evidence_json)
     VALUES ($1, $2, $3, $4, 'AUTO_SCRIPT', $5, $6)
     RETURNING id`,
    [userId, workTypeId, units, credits, status, JSON.stringify(evidence)]
  );
  if (autoApprove) {
    await appendLedger({
      userId,
      delta: credits,
      reason: `Auto-approved: work type ${workTypeId}`,
      submissionId: sub.rows[0].id,
    });
  }
}

/**
 * Map a Khan Academy session to a work type course via keyword matching
 * on title/subtitle. Course keys: khan_fractions, khan_mult_div, khan_word_problems.
 * Admin can adjust mappings in /admin/rules if Khan renames courses.
 */
function matchesCourse(session: { title: string; subtitle?: string }, courseKey: string): boolean {
  const text = `${session.title} ${session.subtitle ?? ''}`.toLowerCase();
  switch (courseKey) {
    case 'khan_fractions':
      return /fraction|decimal|percent/.test(text);
    case 'khan_mult_div':
      return /multiplicat|divisio|division/.test(text);
    case 'khan_word_problems':
      return /word problem|mixed|application/.test(text);
    default:
      return false;
  }
}
