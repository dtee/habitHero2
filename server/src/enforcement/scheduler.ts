/**
 * Scheduler — recurring enforcement tick:
 *   1. Activate SCHEDULED redemptions whose starts_at <= now
 *   2. Expire ACTIVE redemptions whose ends_at <= now
 *   3. Expire manual_bypasses whose ends_at <= now
 *   4. Recompute desired rules; push to AdGuard only when state changed
 *   5. Retry failed syncs
 *
 * The cadence is configurable (settings key `enforcement.cadence_minutes`,
 * default 5). Redemption and bypass creation push immediately, so this tick is
 * only for expiry and the periodic re-check / retry.
 */
import cron from 'node-cron';
import { query, many } from '../db/pool.js';
import { syncEnforcement } from './sync.js';
import { getSettings } from '../services/settings.js';

let lastRuleHash = '';

/**
 * Build a cron expression that fires every `minutes` minutes. Node-cron does
 * not support sub-minute steps, so this is whole-minute granularity. Values are
 * clamped to the range node-cron can express cleanly.
 */
export function buildCadenceCron(minutes: number): string {
  const m = Math.min(60, Math.max(1, Math.round(minutes)));
  // 1 -> every minute; otherwise every m-th minute of the hour.
  if (m === 1) return '* * * * * *';
  return `0 */${m} * * * *`;
}

export function startScheduler() {
  getSettings()
    .then((settings) => {
      const minutes = settings.enforcementCadenceMinutes;
      const expression = buildCadenceCron(minutes);
      cron.schedule(expression, async () => {
        try {
          // 1. Activate SCHEDULED redemptions
          await query(
            `UPDATE access_redemptions SET status = 'ACTIVE'
             WHERE status = 'SCHEDULED' AND starts_at <= now()`
          );

          // 2. Expire ACTIVE redemptions
          const expired = await query(
            `UPDATE access_redemptions SET status = 'EXPIRED'
             WHERE status = 'ACTIVE' AND ends_at <= now()`
          );

          // 3. Expire manual bypasses
          await query(
            `UPDATE manual_bypass SET status = 'EXPIRED'
             WHERE status = 'ACTIVE' AND ends_at IS NOT NULL AND ends_at <= now()`
          );

          // 4. Recompute + push rules (syncEnforcement handles change detection
          //    by comparing against last pushed state via audit log)
          const result = await syncEnforcement();
          if (!result.ok) {
            console.error(`Scheduler sync failed: ${result.error}`);
          }
        } catch (err: any) {
          console.error(`Scheduler tick error: ${err.message}`);
        }
      });

      console.log(
        `Enforcement scheduler started (every ${minutes} minute${minutes === 1 ? '' : 's'}, cron "${expression}").`
      );
    })
    .catch((err) => {
      // Settings unreadable at boot: fall back to a safe cadence so enforcement
      // still runs and retries.
      console.error(`Scheduler could not read settings: ${(err as Error).message} — using 5-minute default`);
      cron.schedule(buildCadenceCron(5), async () => {
        try {
          await query(
            `UPDATE access_redemptions SET status = 'ACTIVE'
             WHERE status = 'SCHEDULED' AND starts_at <= now()`
          );
          await query(
            `UPDATE access_redemptions SET status = 'EXPIRED'
             WHERE status = 'ACTIVE' AND ends_at <= now()`
          );
          await query(
            `UPDATE manual_bypass SET status = 'EXPIRED'
             WHERE status = 'ACTIVE' AND ends_at IS NOT NULL AND ends_at <= now()`
          );
          const result = await syncEnforcement();
          if (!result.ok) {
            console.error(`Scheduler sync failed: ${result.error}`);
          }
        } catch (err: any) {
          console.error(`Scheduler tick error: ${err.message}`);
        }
      });
      console.log('Enforcement scheduler started (5-minute fallback).');
    });
}