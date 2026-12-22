/**
 * SyncService — pushes desired AdGuard rules, records last-sync state,
 * retries on failure, and re-asserts on boot (self-heal partial pushes).
 *
 * Scheduled syncs only push when this server's desired rules changed (or the
 * previous push failed). This matters when more than one Habit Hero instance
 * (for example dev and prod) shares one AdGuard Home: without change detection
 * each scheduler tick re-pushed its own stale state and the two instances
 * overwrote each other. A manual "Sync to AdGuard Now" always forces a push
 * and verifies the read-back.
 *
 * Forever-unblock markers: a `! hh:forever-unblock <client> <timestamp>` comment
 * line in AdGuard's user rules tells every instance sharing this AdGuard that a
 * device is intentionally unblocked and must not be auto-reblocked by a later
 * sync. Sync honors those markers (a marked client is pushed WITHOUT its
 * catch-all block rule) and drops them when force-blackout is applied (a UI
 * Block wins over the marker). See enforcement/foreverMarkers.ts.
 */
import crypto from 'crypto';
import { query, many } from '../db/pool.js';
import { buildDesiredRules, type DeviceRuleState } from './ruleBuilder.js';
import { applyForeverMarkers, buildMarkerLines, parseForeverMarkers } from './foreverMarkers.js';
import { AdGuardClient } from '../services/adguard.js';

let lastSyncOk = false;
let lastSyncAt: Date | null = null;
let lastSyncError: string | null = null;
let lastPushedHash: string | null = null;

export interface SyncOptions {
  /** Push even when the desired rule set has not changed since the last push. */
  force?: boolean;
  /** Managed client names to assert a forever-unblock marker for (this push only). */
  markerClientNames?: string[];
  /** Managed client names whose forever-unblock marker must be removed (this push only). */
  dropMarkerClientNames?: string[];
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

interface ManagedDeviceRow {
  adguard_client_name: string;
  force_blackout: boolean;
  eligible: boolean;
}

/**
 * Compute the full rule set to push, honoring forever-unblock markers that live
 * in AdGuard itself and applying this push's marker-assert request.
 */
async function buildRulesToPush(
  options: SyncOptions,
  client: AdGuardClient
): Promise<{ rules: string[]; devices: DeviceRuleState[]; isBlocked: boolean; reason: string }> {
  const desired = await buildDesiredRules();

  // Managed clients this instance knows about, and which are force-blocked.
  // The marker must not hold a force-blocked device (UI Block wins).
  const deviceRows = await many<ManagedDeviceRow>(
    `SELECT d.adguard_client_name,
            (d.force_blackout
             OR COALESCE(u.force_blackout, false)
             OR dg.force_blackout) AS force_blackout,
            (d.mac_address IS NOT NULL OR (d.ip_address IS NOT NULL)) AS eligible
     FROM devices d
     JOIN device_groups dg ON dg.id = d.group_id
     LEFT JOIN users u ON u.id = d.user_id
     WHERE d.is_active = true`
  );
  const knownClients = new Set(deviceRows.map((d) => d.adguard_client_name));
  const forceBlockedClients = new Set(
    deviceRows.filter((d) => d.force_blackout).map((d) => d.adguard_client_name)
  );

  // Live AdGuard rules: the source of truth for existing markers.
  const liveRules = await client.getUserRules();

  // Honor markers: a marked, non-force-blocked client is pushed without its
  // catch-all block rule; markers are de-duplicated and kept stable.
  let finalRules = applyForeverMarkers(desired.rules, liveRules, {
    knownClients,
    forceBlockedClients,
  });

  // Apply this push's marker-assert request (forever bypass). Existing markers
  // are preserved, not duplicated; force-blocked clients are not marked.
  const assert = options.markerClientNames ?? [];
  if (assert.length > 0) {
    const markerLines = buildMarkerLines(
      assert.filter((name) => knownClients.has(name) && !forceBlockedClients.has(name)),
      new Date(),
      finalRules
    );
    finalRules = [...finalRules, ...markerLines.filter((m) => !finalRules.includes(m))];
  }

  // Apply this push's marker-drop request (force-blackout). A UI Block must win
  // over the forever-unblock marker: remove the marker line for each dropped
  // client so the next sync re-blocks it.
  const drop = options.dropMarkerClientNames ?? [];
  if (drop.length > 0) {
    const dropSet = new Set(drop);
    finalRules = finalRules.filter((rule) => {
      const markers = parseForeverMarkers([rule]);
      for (const clientName of markers.keys()) {
        if (dropSet.has(clientName)) return false;
      }
      return true;
    });
  }

  return { rules: finalRules, devices: desired.devices, isBlocked: desired.isBlocked, reason: desired.reason };
}

export async function syncEnforcement(options: SyncOptions = {}): Promise<SyncResult> {
  try {
    const client = new AdGuardClient();
    await client.init();
    const { rules: finalRules, isBlocked, reason } = await buildRulesToPush(options, client);
    const hash = rulesFingerprint(finalRules);
    if (!options.force && lastSyncOk && lastPushedHash === hash) {
      return { ok: true, skipped: true };
    }

    await client.setRules(finalRules);

    // Verify AdGuard really holds the rules we just pushed (and that another
    // instance did not overwrite them immediately).
    const live = await client.getUserRules();
    const wanted = new Set(finalRules);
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
      [JSON.stringify({ ruleCount: finalRules.length, isBlocked, reason })]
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