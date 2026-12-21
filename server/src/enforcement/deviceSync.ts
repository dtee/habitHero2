/**
 * DeviceSync — keeps Habit Hero's managed AdGuard clients (`hh-...`) in sync
 * with the devices table, then pushes the per-device `$client=` rules.
 *
 * Order matters:
 *   1. add/update clients that are desired (so new rules can match them);
 *   2. push and verify rules;
 *   3. delete stale managed clients (only after rules succeeded).
 *
 * Only clients whose names start with `hh-` are managed. Manual clients and
 * AdGuard auto-clients are never touched.
 */
import crypto from 'crypto';
import { many, query } from '../db/pool.js';
import { AdGuardClient, type AdGuardClientRecord } from '../services/adguard.js';
import {
  classifyIp,
  isManagedClientName,
  normalizeIp,
  normalizeMac,
} from '../services/deviceIdentity.js';
import { syncEnforcement, type SyncResult } from './sync.js';

export interface DeviceClientRow {
  id: string;
  name: string;
  adguard_client_name: string;
  mac_address: string | null;
  ip_address: string | null;
  is_active: boolean;
}

export interface DesiredClient {
  deviceId: string;
  client: AdGuardClientRecord;
}

export interface ClientUpdate {
  /** Existing AdGuard client name to update (may differ on a device rename). */
  fromName: string;
  desired: DesiredClient;
}

export interface ClientChanges {
  adds: DesiredClient[];
  updates: ClientUpdate[];
  deletes: AdGuardClientRecord[];
}

export interface DeviceSyncOptions {
  force?: boolean;
  actorId?: string | null;
}

export interface DeviceSyncResult {
  ok: boolean;
  error?: string;
  skipped?: boolean;
  added: number;
  updated: number;
  deleted: number;
  rules?: SyncResult;
}

let lastSyncOk = false;
let lastSyncAt: Date | null = null;
let lastSyncError: string | null = null;
let lastPushedHash: string | null = null;

export function getDeviceSyncStatus() {
  return { ok: lastSyncOk, at: lastSyncAt, error: lastSyncError };
}

export function desiredClientIds(
  device: Pick<DeviceClientRow, 'mac_address' | 'ip_address'>
): string[] {
  const ids: string[] = [];
  const mac = normalizeMac(device.mac_address);
  if (mac) ids.push(mac);
  const ip = normalizeIp(device.ip_address);
  if (ip) {
    const cls = classifyIp(ip);
    if (cls?.isLan) ids.push(ip);
  }
  return [...new Set(ids)];
}

/** Build the desired managed AdGuard clients from device rows. */
export function buildDesiredClients(devices: DeviceClientRow[]): DesiredClient[] {
  const desired: DesiredClient[] = [];
  for (const d of devices) {
    if (!d.is_active) continue;
    if (!isManagedClientName(d.adguard_client_name)) continue;
    const ids = desiredClientIds(d);
    if (ids.length === 0) continue;
    desired.push({
      deviceId: d.id,
      client: {
        name: d.adguard_client_name,
        ids,
        use_global_settings: true,
      },
    });
  }
  return desired.sort((a, b) => a.client.name.localeCompare(b.client.name));
}

function canonicalIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  return [...new Set(ids.filter((x): x is string => typeof x === 'string').map(normalizeAdGuardId))].sort();
}

/** Normalize an AdGuard client identifier for conflict/comparison checks. */
export function normalizeAdGuardId(raw: string): string {
  const value = raw.trim().toLowerCase();
  const mac = normalizeMac(value);
  if (mac) return mac;
  if (value.endsWith('/32')) {
    const ip = normalizeIp(value.slice(0, -3));
    if (ip) return ip;
  }
  const ip = normalizeIp(value);
  if (ip) return ip;
  return value;
}

function sameIds(a: unknown, b: unknown): boolean {
  const left = canonicalIds(a);
  const right = canonicalIds(b);
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

/** Compute client creates/updates/deletes against the live AdGuard clients. */
export function computeClientChanges(
  desired: DesiredClient[],
  live: AdGuardClientRecord[]
): ClientChanges {
  const managedLive = live.filter((c) => isManagedClientName(c.name));
  const liveByName = new Map(managedLive.map((c) => [c.name, c]));
  const desiredNames = new Set(desired.map((d) => d.client.name));
  const orphanManaged = managedLive.filter((c) => !desiredNames.has(c.name));
  const matchedOrphans = new Set<string>();

  const adds: DesiredClient[] = [];
  const updates: ClientUpdate[] = [];
  for (const d of desired) {
    const existing = liveByName.get(d.client.name);
    if (existing) {
      const needsUpdate =
        !sameIds(existing.ids, d.client.ids) ||
        existing.use_global_settings !== true;
      if (needsUpdate) updates.push({ fromName: existing.name, desired: d });
      continue;
    }
    // A renamed device (or one whose IP changed) can reuse an existing managed
    // client with overlapping IDs via an in-place update; AdGuard v1.0.2
    // rejects creating a second client with the same IP/MAC.
    const desiredIdSet = new Set(canonicalIds(d.client.ids));
    const reusable = orphanManaged.find(
      (c) =>
        !matchedOrphans.has(c.name) &&
        canonicalIds(c.ids).some((id) => desiredIdSet.has(id))
    );
    if (reusable) {
      matchedOrphans.add(reusable.name);
      updates.push({ fromName: reusable.name, desired: d });
    } else {
      adds.push(d);
    }
  }

  const deletes = orphanManaged.filter((c) => !matchedOrphans.has(c.name));
  return { adds, updates, deletes };
}

async function loadDesiredClients(): Promise<DesiredClient[]> {
  const rows = await many<DeviceClientRow>(
    `SELECT id, name, adguard_client_name, mac_address, host(ip_address) AS ip_address, is_active
     FROM devices
     WHERE is_active = true
     ORDER BY adguard_client_name`
  );
  return buildDesiredClients(rows);
}

function desiredFingerprint(desired: DesiredClient[]): string {
  const normalized = desired.map((d) => ({
    name: d.client.name,
    ids: canonicalIds(d.client.ids),
    use_global_settings: true,
  }));
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

let syncChain: Promise<void> = Promise.resolve();

async function withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const previous = syncChain;
  syncChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function auditDeviceSync(
  actorId: string | null,
  action: 'DEVICE_ADGUARD_SYNC' | 'DEVICE_ADGUARD_SYNC_FAILED',
  detail: Record<string, unknown>
): Promise<void> {
  try {
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json)
       VALUES ($1, $2, 'device_clients', $3)`,
      [actorId, action, JSON.stringify(detail)]
    );
  } catch (err) {
    console.error('Device sync audit log failed:', (err as Error).message);
  }
}

export async function syncDevicesToAdGuard(
  options: DeviceSyncOptions = {}
): Promise<DeviceSyncResult> {
  return withSyncLock(async () => {
    const force = options.force === true;
    const actorId = options.actorId ?? null;
    let added = 0;
    let updated = 0;
    let deleted = 0;

    try {
      const desired = await loadDesiredClients();
      const hash = desiredFingerprint(desired);
      const clientsUnchanged = lastSyncOk && lastPushedHash === hash;

      if (!force && clientsUnchanged) {
        // Clients are already in the state this process last pushed. Still run
        // the normal rule sync (it has its own change detection) so a device
        // group/whitelist change that left client IDs unchanged is not missed.
        const rules = await syncEnforcement({ force: false });
        if (!rules.ok) {
          lastSyncOk = false;
          lastSyncError = rules.error ?? 'Rule sync failed';
          return { ok: false, error: lastSyncError, added, updated, deleted, rules };
        }
        return { ok: true, skipped: true, added, updated, deleted, rules };
      }

      const adguard = new AdGuardClient();
      let live: AdGuardClientRecord[];
      try {
        live = await adguard.getClients();
      } catch (err) {
        throw new Error(`Could not read AdGuard clients: ${(err as Error).message}`);
      }

      const changes = computeClientChanges(desired, live);
      const errors: string[] = [];

      // 1. Update/rename and add desired clients before pushing rules.
      for (const u of changes.updates) {
        const d = u.desired;
        try {
          await adguard.updateClient(u.fromName, d.client);
          updated += 1;
        } catch (err) {
          errors.push(
            u.fromName === d.client.name
              ? `update ${d.client.name}: ${(err as Error).message}`
              : `rename ${u.fromName} -> ${d.client.name}: ${(err as Error).message}`
          );
        }
      }
      for (const d of changes.adds) {
        try {
          await adguard.addClient(d.client);
          added += 1;
        } catch (err) {
          errors.push(`add ${d.client.name}: ${(err as Error).message}`);
        }
      }

      // 2. Push and verify rules before deleting anything.
      const rules = await syncEnforcement({ force });
      if (!rules.ok) {
        errors.push(`rules: ${rules.error ?? 'sync failed'}`);
      }

      // 3. Delete stale managed clients only when rules succeeded: if rule
      //    push failed, keep the old clients until a later sync.
      if (rules.ok && errors.length === 0) {
        for (const c of changes.deletes) {
          try {
            await adguard.deleteClient(c.name);
            deleted += 1;
          } catch (err) {
            errors.push(`delete ${c.name}: ${(err as Error).message}`);
          }
        }
      }

      if (errors.length > 0) {
        throw new Error(errors.join('; '));
      }

      lastSyncOk = true;
      lastSyncAt = new Date();
      lastSyncError = null;
      lastPushedHash = hash;
      await auditDeviceSync(actorId, 'DEVICE_ADGUARD_SYNC', {
        added,
        updated,
        deleted,
        clientCount: desired.length,
      });
      return { ok: true, added, updated, deleted, rules };
    } catch (err) {
      const message = (err as Error).message || String(err);
      lastSyncOk = false;
      lastSyncError = message;
      lastPushedHash = null;
      await auditDeviceSync(actorId, 'DEVICE_ADGUARD_SYNC_FAILED', {
        error: message,
        added,
        updated,
        deleted,
      });
      return { ok: false, error: message, added, updated, deleted };
    }
  });
}
