/**
 * Scheduler — 30s cron tick:
 *   1. Activate SCHEDULED redemptions whose starts_at <= now
 *   2. Expire ACTIVE redemptions whose ends_at <= now
 *   3. Expire manual_bypasses whose ends_at <= now
 *   4. Recompute desired rules; push to AdGuard only when state changed
 *   5. Retry failed syncs
 */
import cron from 'node-cron';
import { query, many } from '../db/pool.js';
import { syncEnforcement } from './sync.js';

let lastRuleHash = '';

export function startScheduler() {
  cron.schedule('*/30 * * * * *', async () => {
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

  console.log('Enforcement scheduler started (30s tick).');
}
