/**
 * SyncService — pushes desired AdGuard rules, records last-sync state,
 * retries on failure, and re-asserts on boot (self-heal partial pushes).
 */
import { query, one } from '../db/pool.js';
import { buildDesiredRules } from './ruleBuilder.js';
import { AdGuardClient } from '../services/adguard.js';

let lastSyncOk = false;
let lastSyncAt: Date | null = null;
let lastSyncError: string | null = null;

export function getSyncStatus() {
  return { ok: lastSyncOk, at: lastSyncAt, error: lastSyncError };
}

export async function syncEnforcement(): Promise<{ ok: boolean; error?: string }> {
  try {
    const desired = await buildDesiredRules();
    const client = new AdGuardClient();
    await client.init();
    await client.setRules(desired.rules);
    lastSyncOk = true;
    lastSyncAt = new Date();
    lastSyncError = null;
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
  const result = await syncEnforcement();
  if (!result.ok) {
    console.error(`Boot sync failed: ${result.error} — will retry on next scheduler tick`);
  }
}
