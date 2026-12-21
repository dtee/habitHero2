/**
 * SyncService — pushes desired AdGuard rules, records last-sync state,
 * retries on failure, and re-asserts on boot (self-heal partial pushes).
 *
 * Scheduled syncs only push when this server's desired rules changed (or the
 * previous push failed). This matters when more than one Habit Hero instance
 * (for example dev and prod) shares one AdGuard Home: without change detection
 * each scheduler tick re-pushed its own stale state and the two instances
 * overwrote each other every 30 seconds. A manual "Sync to AdGuard Now" always
 * forces a push and verifies the read-back.
 */
import crypto from 'crypto';
import { query, one } from '../db/pool.js';
import { buildDesiredRules } from './ruleBuilder.js';
import { AdGuardClient } from '../services/adguard.js';

let lastSyncOk = false;
let lastSyncAt: Date | null = null;
let lastSyncError: string | null = null;
let lastPushedHash: string | null = null;

export interface SyncOptions {
  /** Push even when the desired rule set has not changed since the last push. */
  force?: boolean;
}

export interface SyncResult {
  ok: boolean;
  error?: string;
  /** True when the desired rules were unchanged and no push was needed. */
  skipped?: boolean;
}

export function getSyncStatus() {
  return { ok: lastSyncOk, at: lastSyncAt, error: lastSyncError };
}

function rulesFingerprint(rules: string[]): string {
  return crypto.createHash('sha256').update(JSON.stringify([...rules].sort())).digest('hex');
}

export async function syncEnforcement(options: SyncOptions = {}): Promise<SyncResult> {
  try {
    const desired = await buildDesiredRules();
    const hash = rulesFingerprint(desired.rules);
    if (!options.force && lastSyncOk && lastPushedHash === hash) {
      return { ok: true, skipped: true };
    }

    const client = new AdGuardClient();
    await client.init();
    await client.setRules(desired.rules);

    // Verify AdGuard really holds the rules we just pushed (and that another
    // instance did not overwrite them immediately).
    const live = await client.getUserRules();
    const wanted = new Set(desired.rules);
    const liveSet = new Set(live);
    const matches = wanted.size === liveSet.size && [...wanted].every((r) => liveSet.has(r));
    if (!matches) {
      throw new Error('AdGuard did not accept the rule update — live rules still differ after push');
    }

    lastSyncOk = true;
    lastSyncAt = new Date();
    lastSyncError = null;
    lastPushedHash = hash;
    // Record sync success in DB for admin visibility
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json)
       VALUES (NULL, 'ADGUARD_SYNC', 'rules_push', $1)`,
      [JSON.stringify({ ruleCount: desired.rules.length, isBlocked: desired.isBlocked, reason: desired.reason })]
    );
    return { ok: true };
  } catch (err: any) {
    lastSyncOk = false;
    lastSyncError = err.message;
    lastPushedHash = null;
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json)
       VALUES (NULL, 'ADGUARD_SYNC_FAILED', 'rules_push', $1)`,
      [JSON.stringify({ error: err.message })]
    );
    return { ok: false, error: err.message };
  }
}

export async function bootSync(): Promise<void> {
  // Re-assert desired state on boot — self-heals any partial pushes
  const result = await syncEnforcement({ force: true });
  if (!result.ok) {
    console.error(`Boot sync failed: ${result.error} — will retry on next scheduler tick`);
  }
}
