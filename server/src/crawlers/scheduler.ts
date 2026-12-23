/**
 * Scheduled account sync — runs every 2 hours between 07:00 and 23:00 in the
 * household timezone (07, 09, 11, 13, 15, 17, 19, 21, 23). Each active linked account
 * with a supported provider is synced on its own, so one bad credential never
 * blocks the others. Every run is recorded in automation_runs (ACCOUNT_SYNC).
 */
import cron from 'node-cron';
import { many } from '../db/pool.js';
import { getSettings } from '../services/settings.js';
import { providerAdapters } from './registry.js';
import { runAutoCheck } from './runner.js';

// Use an explicit hour list: node-cron 3.0.3 mis-parses the range/step form
// "7-23/2" as even hours (08, 10, ... 22), which put the first sync at 08:00
// and the last at 22:00 instead of 07:00 and 23:00.
export const ACCOUNT_SYNC_CRON = '0 7,9,11,13,15,17,19,21,23 * * *';
export const DEFAULT_ACCOUNT_SYNC_TIMEZONE = 'America/Los_Angeles';

export interface SyncAccountRow {
  id: string;
  user_id: string;
  provider: string;
}

export interface AccountSyncRunOutcome {
  status: string;
  creditsAwarded: number;
  error?: string;
  accounts?: Array<{ status: string; error?: string }>;
}

export interface ScheduledSyncDeps {
  accounts: SyncAccountRow[];
  supportedProviders: Set<string>;
  runAccountSync(userId: string, accountId: string): Promise<AccountSyncRunOutcome>;
  log?: (line: string) => void;
}

export interface ScheduledSyncSummary {
  attempted: number;
  ok: number;
  failed: number;
  skipped: number;
}

export async function runScheduledAccountSync(
  deps: ScheduledSyncDeps
): Promise<ScheduledSyncSummary> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const summary: ScheduledSyncSummary = { attempted: 0, ok: 0, failed: 0, skipped: 0 };

  for (const account of deps.accounts) {
    if (!deps.supportedProviders.has(account.provider)) {
      summary.skipped += 1;
      continue;
    }
    summary.attempted += 1;
    try {
      const result = await deps.runAccountSync(account.user_id, account.id);
      const accountResult = result.accounts?.[0];
      const failed = result.status === 'FAILED' || accountResult?.status === 'error';
      if (failed) {
        summary.failed += 1;
        log(
          `[account-sync] ${account.provider} ${account.id}: failed — ${
            accountResult?.error ?? result.error ?? 'unknown error'
          }`
        );
      } else {
        summary.ok += 1;
        log(
          `[account-sync] ${account.provider} ${account.id}: ${
            accountResult?.status ?? result.status
          }, +${result.creditsAwarded} credits`
        );
      }
    } catch (err) {
      summary.failed += 1;
      log(
        `[account-sync] ${account.provider} ${account.id}: error — ${
          (err as Error)?.message ?? String(err)
        }`
      );
    }
  }

  log(
    `[account-sync] finished: ${summary.ok} ok, ${summary.failed} failed, ${summary.skipped} skipped`
  );
  return summary;
}

/** Read the household timezone, falling back when settings are unavailable/invalid. */
async function resolveTimezone(): Promise<string> {
  try {
    const settings = await getSettings();
    if (settings.timezone) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: settings.timezone });
        return settings.timezone;
      } catch {
        console.error(
          `[account-sync] invalid timezone "${settings.timezone}" in settings — using ${DEFAULT_ACCOUNT_SYNC_TIMEZONE}`
        );
      }
    }
  } catch (err) {
    console.error(
      `[account-sync] could not read settings: ${(err as Error)?.message ?? err} — using ${DEFAULT_ACCOUNT_SYNC_TIMEZONE}`
    );
  }
  return DEFAULT_ACCOUNT_SYNC_TIMEZONE;
}

export async function startAccountSyncScheduler(): Promise<void> {
  const timezone = await resolveTimezone();
  let running = false;

  cron.schedule(
    ACCOUNT_SYNC_CRON,
    async () => {
      if (running) {
        console.log('[account-sync] previous run still in progress — skipping this tick');
        return;
      }
      running = true;
      try {
        const accounts = await many<SyncAccountRow>(
          `SELECT id, user_id, provider FROM user_accounts
           WHERE is_active = true
           ORDER BY provider, created_at`
        );
        await runScheduledAccountSync({
          accounts,
          supportedProviders: new Set(providerAdapters.map((a) => a.provider)),
          runAccountSync: (userId, accountId) =>
            runAutoCheck(userId, 'ACCOUNT_SYNC', undefined, { accountId }),
        });
      } catch (err) {
        console.error(`[account-sync] scheduled run failed: ${(err as Error)?.message ?? err}`);
      } finally {
        running = false;
      }
    },
    { timezone }
  );

  console.log(
    `Account sync scheduler started (cron "${ACCOUNT_SYNC_CRON}", timezone ${timezone}; 07:00–23:00 every 2 hours).`
  );
}
