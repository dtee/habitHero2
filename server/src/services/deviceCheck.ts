/**
 * Read-only device check: compares Habit Hero devices against live AdGuard
 * clients, live AdGuard rules, and OPNsense's ARP table. Writes nothing.
 */
import { many } from '../db/pool.js';
import { AdGuardClient, type AdGuardClientRecord } from './adguard.js';
import { OpnsenseClient, type ArpEntry } from './opnsense.js';
import { isManagedClientName, normalizeMac } from './deviceIdentity.js';
import {
  buildDesiredClients,
  computeClientChanges,
  normalizeAdGuardId,
  type DeviceClientRow,
  type DesiredClient,
} from '../enforcement/deviceSync.js';
import { buildDesiredRules, rulesBlockClient, type DeviceRuleState } from '../enforcement/ruleBuilder.js';
import { parseForeverMarkers } from '../enforcement/foreverMarkers.js';

export interface CheckDeviceRow extends DeviceClientRow {
  group_id: string;
  user_id: string | null;
  group_name: string;
  owner_name: string | null;
  owner_username: string | null;
  force_blackout: boolean;
  last_seen_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export type ClientCheckStatus =
  | 'synced'
  | 'missing'
  | 'drift'
  | 'conflict'
  | 'not-configured'
  | 'unknown';
export type OpnsenseCheckStatus = 'match' | 'available' | 'mismatch' | 'not-seen' | 'no-ip' | 'unknown';
export type RuleCheckStatus = 'synced' | 'drift' | 'not-configured' | 'unknown';

export interface DeviceCheckReport {
  checkedAt: string;
  adguardClientsOk: boolean;
  adguardRulesOk: boolean;
  opnsenseOk: boolean;
  rulesInSync: boolean | null;
  devices: Array<{
    id: string;
    name: string;
    ownerUserId: string | null;
    ownerName: string | null;
    groupId: string;
    groupName: string;
    macAddress: string | null;
    ipAddress: string | null;
    adguardClientName: string;
    isActive: boolean;
    forceBlackout: boolean;
    lastSeenAt: Date | null;
    adguardClient: {
      status: ClientCheckStatus;
      desiredIds: string[];
      liveIds: string[] | null;
      inSync: boolean | null;
      conflictWith: string | null;
    };
    rules: {
      status: RuleCheckStatus;
      desiredBlocked: boolean | null;
      actualBlocked: boolean | null;
    };
    opnsense: {
      status: OpnsenseCheckStatus;
      arpMac: string | null;
      hostname: string | null;
    };
  }>;
  orphanClients: Array<{ name: string; ids: string[] }>;
  conflicts: Array<
    | { type: 'duplicate-ip'; ip: string; deviceIds: string[] }
    | {
        type: 'adguard-id-conflict';
        deviceId: string;
        deviceName: string;
        clientName: string;
        conflictingClientName: string;
        id: string;
      }
  >;
}

export async function checkDevices(): Promise<DeviceCheckReport> {
  const deviceRows = await many<CheckDeviceRow>(
    `SELECT d.id, d.group_id, d.user_id, d.name, d.adguard_client_name,
            d.mac_address, host(d.ip_address) AS ip_address, d.is_active,
            d.force_blackout, d.last_seen_at, d.created_at, d.updated_at,
            dg.name AS group_name,
            u.display_name AS owner_name, u.username AS owner_username
     FROM devices d
     JOIN device_groups dg ON dg.id = d.group_id
     LEFT JOIN users u ON u.id = d.user_id
     ORDER BY u.display_name NULLS LAST, dg.name, d.name`
  );

  const desiredClients = buildDesiredClients(deviceRows);
  const desiredRules = await buildDesiredRules();
  const ruleStates = new Map<string, DeviceRuleState>(
    desiredRules.devices.map((s) => [s.deviceId, s])
  );

  const adguard = new AdGuardClient();
  let liveClients: AdGuardClientRecord[] | null = null;
  let liveRules: string[] | null = null;
  try {
    liveClients = await adguard.getClients();
  } catch {
    liveClients = null;
  }
  try {
    liveRules = await adguard.getUserRules();
  } catch {
    liveRules = null;
  }

  let arpEntries: ArpEntry[] | null = null;
  try {
    arpEntries = await new OpnsenseClient().getArp();
  } catch {
    arpEntries = null;
  }

  const changes = liveClients ? computeClientChanges(desiredClients, liveClients) : null;
  const updateNames = new Set(changes?.updates.map((u) => u.desired.client.name) ?? []);
  const renameFromByDesiredName = new Map(
    (changes?.updates ?? [])
      .filter((u) => u.fromName !== u.desired.client.name)
      .map((u) => [u.desired.client.name, u.fromName])
  );
  const liveClientByName = new Map(
    (liveClients ?? []).filter((c) => isManagedClientName(c.name)).map((c) => [c.name, c])
  );
  const desiredClientByName = new Map<string, DesiredClient>(
    desiredClients.map((d) => [d.client.name, d])
  );
  const conflicts: DeviceCheckReport['conflicts'] = [];

  const desiredRuleSet = new Set(desiredRules.rules);
  const liveRuleSet = liveRules ? new Set(liveRules) : null;
  // Forever-unblock markers are comment lines the sync intentionally carries;
  // they are not rule drift. A marker-held client is unblocked on purpose, so
  // the rules-in-sync comparison and per-device rule status must not count the
  // suppressed block rule (or the marker line) as drift.
  const markers = parseForeverMarkers(liveRules ?? []);
  const markerHeldClients = new Set(markers.keys());
  const rulesInSync =
    liveRules && liveRuleSet
      ? desiredRuleSet.size === liveRuleSet.size &&
        [...desiredRuleSet].every((r) => liveRuleSet.has(r))
      : null;

  const devices: DeviceCheckReport['devices'] = deviceRows.map((d) => {
    const desired = desiredClientByName.get(d.adguard_client_name);
    const state = ruleStates.get(d.id);
    const liveClient = liveClientByName.get(d.adguard_client_name) ?? null;
    const renamedFrom = renameFromByDesiredName.get(d.adguard_client_name) ?? null;

    let clientStatus: ClientCheckStatus;
    let clientInSync: boolean | null;
    let conflictWith: string | null = null;
    if (!desired) {
      clientStatus = 'not-configured';
      clientInSync = null;
    } else if (!liveClients) {
      clientStatus = 'unknown';
      clientInSync = null;
    } else if (renamedFrom) {
      clientStatus = 'drift';
      clientInSync = false;
    } else if (!liveClient) {
      const desiredIdSet = new Set(desired.client.ids.map(normalizeAdGuardId));
      let conflict: { name: string; id: string } | null = null;
      for (const c of liveClients) {
        if (c.name === d.adguard_client_name) continue;
        const overlap = (Array.isArray(c.ids) ? c.ids : [])
          .map((id) => normalizeAdGuardId(String(id)))
          .find((id) => desiredIdSet.has(id));
        if (overlap) {
          conflict = { name: c.name, id: overlap };
          break;
        }
      }
      if (conflict) {
        clientStatus = 'conflict';
        clientInSync = false;
        conflictWith = conflict.name;
        conflicts.push({
          type: 'adguard-id-conflict',
          deviceId: d.id,
          deviceName: d.name,
          clientName: d.adguard_client_name,
          conflictingClientName: conflict.name,
          id: conflict.id,
        });
      } else {
        clientStatus = 'missing';
        clientInSync = false;
      }
    } else if (updateNames.has(d.adguard_client_name)) {
      clientStatus = 'drift';
      clientInSync = false;
    } else {
      clientStatus = 'synced';
      clientInSync = true;
    }

    const eligible = Boolean(desired);
    let ruleStatus: RuleCheckStatus;
    let actualBlocked: boolean | null = null;
    if (!eligible) {
      ruleStatus = 'not-configured';
    } else if (!liveRules) {
      ruleStatus = 'unknown';
    } else {
      actualBlocked = rulesBlockClient(liveRules, d.adguard_client_name);
      // A forever-unblock marker intentionally suppresses the block rule, so a
      // marked client reads as unlocked even when this instance's DB wants it
      // blocked. That is not drift.
      const markerHeld = markerHeldClients.has(d.adguard_client_name);
      ruleStatus = markerHeld || (state && actualBlocked === state.blocked) ? 'synced' : 'drift';
    }

    let opnsenseStatus: OpnsenseCheckStatus;
    let arpMac: string | null = null;
    let hostname: string | null = null;
    if (!d.ip_address) {
      opnsenseStatus = 'no-ip';
    } else if (!arpEntries) {
      opnsenseStatus = 'unknown';
    } else {
      const entry = arpEntries.find((e) => !e.expired && e.ip === d.ip_address);
      if (!entry) {
        opnsenseStatus = 'not-seen';
      } else {
        arpMac = entry.mac;
        hostname = entry.hostname;
        const storedMac = normalizeMac(d.mac_address);
        if (!storedMac) opnsenseStatus = 'available';
        else if (storedMac === entry.mac) opnsenseStatus = 'match';
        else opnsenseStatus = 'mismatch';
      }
    }

    return {
      id: d.id,
      name: d.name,
      ownerUserId: d.user_id,
      ownerName: d.owner_name ?? d.owner_username,
      groupId: d.group_id,
      groupName: d.group_name,
      macAddress: d.mac_address,
      ipAddress: d.ip_address,
      adguardClientName: d.adguard_client_name,
      isActive: d.is_active,
      forceBlackout: d.force_blackout,
      lastSeenAt: d.last_seen_at,
      adguardClient: {
        status: clientStatus,
        desiredIds: desired?.client.ids ?? [],
        liveIds:
          liveClient?.ids ??
          (renamedFrom ? liveClients?.find((c) => c.name === renamedFrom)?.ids ?? null : null),
        inSync: clientInSync,
        conflictWith,
      },
      rules: {
        status: ruleStatus,
        desiredBlocked: state ? state.blocked : null,
        actualBlocked,
      },
      opnsense: {
        status: opnsenseStatus,
        arpMac,
        hostname,
      },
    };
  });

  const orphanClients = liveClients
    ? liveClients
        .filter((c) => isManagedClientName(c.name) && !desiredClientByName.has(c.name))
        .map((c) => ({ name: c.name, ids: Array.isArray(c.ids) ? c.ids : [] }))
    : [];

  const ipGroups = new Map<string, string[]>();
  for (const d of deviceRows) {
    if (!d.is_active || !d.ip_address) continue;
    const list = ipGroups.get(d.ip_address) ?? [];
    list.push(d.id);
    ipGroups.set(d.ip_address, list);
  }
  for (const [ip, ids] of ipGroups) {
    if (ids.length > 1) conflicts.push({ type: 'duplicate-ip', ip, deviceIds: ids });
  }

  return {
    checkedAt: new Date().toISOString(),
    adguardClientsOk: liveClients !== null,
    adguardRulesOk: liveRules !== null,
    opnsenseOk: arpEntries !== null,
    rulesInSync,
    devices,
    orphanClients,
    conflicts,
  };
}
