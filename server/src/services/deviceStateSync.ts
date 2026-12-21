/**
 * "Sync State from AdGuard": read the live AdGuard user rules and persist each
 * device's Unlocked/Blocked state from the presence of its `$client=` catch-all
 * block rule (`||*$client=<client-name>`).
 */
import { many, query } from '../db/pool.js';
import { AdGuardClient } from './adguard.js';
import { rulesBlockClient } from '../enforcement/ruleBuilder.js';

export type DeviceAdguardState = 'blocked' | 'unlocked';

export interface DeviceStateInput {
  id: string;
  name: string;
  adguard_client_name: string;
  adguard_state: DeviceAdguardState | null;
}

export interface DeviceStateResult {
  deviceId: string;
  name: string;
  state: DeviceAdguardState;
  changed: boolean;
}

export interface DeviceStatePlan {
  devices: DeviceStateResult[];
  updated: number;
  unchanged: number;
  blocked: number;
  unlocked: number;
}

export function planDeviceAdguardStates(
  rules: string[],
  devices: DeviceStateInput[]
): DeviceStatePlan {
  const results: DeviceStateResult[] = devices.map((d) => {
    const state: DeviceAdguardState = rulesBlockClient(rules, d.adguard_client_name)
      ? 'blocked'
      : 'unlocked';
    return {
      deviceId: d.id,
      name: d.name,
      state,
      changed: d.adguard_state !== state,
    };
  });
  return {
    devices: results,
    updated: results.filter((d) => d.changed).length,
    unchanged: results.filter((d) => !d.changed).length,
    blocked: results.filter((d) => d.state === 'blocked').length,
    unlocked: results.filter((d) => d.state === 'unlocked').length,
  };
}

export interface DeviceStateSyncResult {
  ok: boolean;
  error?: string;
  syncedAt?: string;
  updated: number;
  unchanged: number;
  blocked: number;
  unlocked: number;
  devices: DeviceStateResult[];
}

export async function syncDeviceStatesFromAdGuard(
  actorId: string | null
): Promise<DeviceStateSyncResult> {
  const adguard = new AdGuardClient();
  let rules: string[];
  try {
    rules = await adguard.getUserRules();
  } catch (err) {
    return {
      ok: false,
      error: `Could not read AdGuard rules: ${(err as Error).message}`,
      updated: 0,
      unchanged: 0,
      blocked: 0,
      unlocked: 0,
      devices: [],
    };
  }

  const devices = await many<DeviceStateInput>(
    `SELECT id, name, adguard_client_name, adguard_state
     FROM devices
     ORDER BY name`
  );
  const plan = planDeviceAdguardStates(rules, devices);
  const syncedAt = new Date();

  for (const d of plan.devices) {
    await query(
      `UPDATE devices
       SET adguard_state = $2, adguard_state_synced_at = $3, updated_at = now()
       WHERE id = $1`,
      [d.deviceId, d.state, syncedAt]
    );
  }

  try {
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json)
       VALUES ($1, 'DEVICE_STATE_SYNC', 'adguard_rules', $2)`,
      [
        actorId,
        JSON.stringify({
          updated: plan.updated,
          unchanged: plan.unchanged,
          blocked: plan.blocked,
          unlocked: plan.unlocked,
          ruleCount: rules.length,
        }),
      ]
    );
  } catch (err) {
    console.error('Device state sync audit failed:', (err as Error).message);
  }

  return {
    ok: true,
    syncedAt: syncedAt.toISOString(),
    updated: plan.updated,
    unchanged: plan.unchanged,
    blocked: plan.blocked,
    unlocked: plan.unlocked,
    devices: plan.devices,
  };
}
