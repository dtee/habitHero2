/**
 * Admin device CRUD, manual IP/MAC handling, and MAC backfill from OPNsense.
 *
 * Every mutation saves to Habit Hero first and then attempts a non-forced
 * AdGuard device sync. A failed sync is returned as a warning; the save stands.
 */
import { many, one, query } from '../db/pool.js';
import {
  classifyIp,
  generateClientName,
  normalizeIp,
  normalizeMac,
} from './deviceIdentity.js';
import { lookupArpForIp } from './deviceDiscovery.js';
import { OpnsenseClient, findMacForIp } from './opnsense.js';
import { syncDevicesToAdGuard, type DeviceSyncResult } from '../enforcement/deviceSync.js';

export class DeviceServiceError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface DeviceRow {
  id: string;
  group_id: string;
  user_id: string | null;
  name: string;
  mac_address: string | null;
  ip_address: string | null;
  adguard_client_name: string;
  force_blackout: boolean;
  is_active: boolean;
  last_seen_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface DeviceInput {
  userId?: string | null;
  groupId?: string;
  name?: string;
  macAddress?: string | null;
  ipAddress?: string | null;
  isActive?: boolean;
}

export interface DeviceMutationResult {
  device: DeviceRow;
  sync: DeviceSyncResult;
}

function cleanName(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new DeviceServiceError(400, 'Device name is required');
  }
  const name = raw.trim();
  if (name.length > 120) throw new DeviceServiceError(400, 'Device name is too long');
  return name;
}

function cleanDeviceIp(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new DeviceServiceError(400, 'Invalid IP address');
  const ip = normalizeIp(raw);
  const cls = classifyIp(ip);
  if (!ip || !cls) throw new DeviceServiceError(400, 'Invalid IP address');
  if (!cls.isLan) {
    throw new DeviceServiceError(
      400,
      'Device IP must be a private LAN IPv4 address (10.x, 172.16-31.x, or 192.168.x). External IPs are recorded only from logins.'
    );
  }
  return ip;
}

function cleanDeviceMac(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new DeviceServiceError(400, 'Invalid MAC address');
  const mac = normalizeMac(raw);
  if (!mac) throw new DeviceServiceError(400, 'Invalid MAC address');
  return mac;
}

async function requireGroup(groupId: string): Promise<void> {
  const group = await one(`SELECT id FROM device_groups WHERE id = $1`, [groupId]);
  if (!group) throw new DeviceServiceError(404, 'Device group not found');
}

async function requireUser(userId: string): Promise<void> {
  const user = await one(`SELECT id FROM users WHERE id = $1`, [userId]);
  if (!user) throw new DeviceServiceError(404, 'User not found');
}

async function assertUniqueMac(mac: string, excludeId?: string): Promise<void> {
  const rows = await many<{ id: string }>(
    excludeId
      ? `SELECT id FROM devices WHERE mac_address = $1 AND id <> $2`
      : `SELECT id FROM devices WHERE mac_address = $1`,
    excludeId ? [mac, excludeId] : [mac]
  );
  if (rows.length > 0) throw new DeviceServiceError(409, 'MAC address is already assigned to another device');
}

async function assertUniqueIp(ip: string, excludeId?: string): Promise<void> {
  const rows = await many<{ id: string }>(
    excludeId
      ? `SELECT id FROM devices WHERE ip_address = $1::inet AND is_active = true AND id <> $2`
      : `SELECT id FROM devices WHERE ip_address = $1::inet AND is_active = true`,
    excludeId ? [ip, excludeId] : [ip]
  );
  if (rows.length > 0) throw new DeviceServiceError(409, 'IP address is already assigned to another active device');
}

async function audit(
  actorId: string | null,
  action: string,
  target: string,
  detail: Record<string, unknown>
): Promise<void> {
  await query(
    `INSERT INTO audit_logs (actor_id, action, target, detail_json)
     VALUES ($1, $2, $3, $4)`,
    [actorId, action, target, JSON.stringify(detail)]
  );
}

async function upsertAdminSighting(
  userId: string | null,
  ip: string | null,
  mac: string | null,
  deviceId: string
): Promise<void> {
  if (!userId || !ip) return;
  await query(
    `INSERT INTO device_sightings
       (user_id, ip_address, ip_scope, mac_address, device_id, source, first_seen_at, last_seen_at, seen_count)
     VALUES ($1, $2::inet, 'internal', $3, $4, 'ADMIN', now(), now(), 1)
     ON CONFLICT (user_id, ip_address) DO UPDATE SET
       mac_address = COALESCE(EXCLUDED.mac_address, device_sightings.mac_address),
       device_id = EXCLUDED.device_id,
       last_seen_at = now()`,
    [userId, ip, mac, deviceId]
  );
}

async function getDevice(id: string): Promise<DeviceRow | undefined> {
  return one<DeviceRow>(
    `SELECT id, group_id, user_id, name, mac_address, host(ip_address) AS ip_address,
            adguard_client_name, force_blackout, is_active, last_seen_at, created_at, updated_at
     FROM devices WHERE id = $1`,
    [id]
  );
}

export async function createDevice(
  actorId: string,
  input: DeviceInput
): Promise<DeviceMutationResult> {
  const name = cleanName(input.name);
  const groupId = input.groupId;
  if (!groupId) throw new DeviceServiceError(400, 'groupId is required');
  await requireGroup(groupId);
  const userId = typeof input.userId === 'string' && input.userId.trim() ? input.userId : null;
  if (userId) await requireUser(userId);
  const ip = cleanDeviceIp(input.ipAddress);
  let mac = cleanDeviceMac(input.macAddress);
  const isActive = input.isActive !== false;

  if (ip && !mac) {
    const arp = await lookupArpForIp(ip);
    if (arp.mac) mac = arp.mac;
  }
  if (mac) await assertUniqueMac(mac);
  if (ip) await assertUniqueIp(ip);

  const names = await many<{ adguard_client_name: string }>(
    `SELECT adguard_client_name FROM devices`
  );
  const clientName = generateClientName(
    name,
    names.map((n) => n.adguard_client_name)
  );

  const inserted = await one<DeviceRow>(
    `INSERT INTO devices
       (group_id, user_id, name, mac_address, ip_address, adguard_client_name, is_active)
     VALUES ($1, $2, $3, $4, $5::inet, $6, $7)
     RETURNING id, group_id, user_id, name, mac_address, host(ip_address) AS ip_address,
               adguard_client_name, force_blackout, is_active, last_seen_at, created_at, updated_at`,
    [groupId, userId, name, mac, ip, clientName, isActive]
  );
  if (!inserted) throw new DeviceServiceError(500, 'Failed to create device');
  await upsertAdminSighting(userId, ip, mac, inserted.id);
  await audit(actorId, 'DEVICE_CREATED', inserted.id, {
    groupId,
    userId,
    name,
    macAddress: mac,
    ipAddress: ip,
    adguardClientName: clientName,
  });
  const sync = await syncDevicesToAdGuard({ force: false, actorId });
  return { device: inserted, sync };
}

export async function updateDevice(
  actorId: string,
  id: string,
  input: DeviceInput
): Promise<DeviceMutationResult> {
  const current = await getDevice(id);
  if (!current) throw new DeviceServiceError(404, 'Device not found');

  const name = input.name !== undefined ? cleanName(input.name) : current.name;
  const groupId = input.groupId !== undefined ? input.groupId : current.group_id;
  await requireGroup(groupId as string);

  let userId = current.user_id;
  if (input.userId !== undefined) {
    if (input.userId === null || input.userId === '') {
      userId = null;
    } else {
      await requireUser(input.userId);
      userId = input.userId;
    }
  }

  const ipChanged = input.ipAddress !== undefined;
  const ip = ipChanged ? cleanDeviceIp(input.ipAddress) : current.ip_address;
  const macProvided = input.macAddress !== undefined;
  let mac = macProvided ? cleanDeviceMac(input.macAddress) : current.mac_address;
  const isActive = input.isActive !== undefined ? input.isActive === true : current.is_active;

  // If the admin set/changed an IP without providing a MAC, try OPNsense once.
  if (ip && !mac && (ipChanged || macProvided)) {
    const arp = await lookupArpForIp(ip);
    if (arp.mac) mac = arp.mac;
  }

  if (mac) await assertUniqueMac(mac, id);
  if (ip && isActive) await assertUniqueIp(ip, id);

  const nameChanged = name !== current.name;
  let clientName = current.adguard_client_name;
  if (nameChanged || !clientName) {
    const names = await many<{ adguard_client_name: string }>(
      `SELECT adguard_client_name FROM devices WHERE id <> $1`,
      [id]
    );
    clientName = generateClientName(
      name,
      names.map((n) => n.adguard_client_name)
    );
  }

  const updated = await one<DeviceRow>(
    `UPDATE devices
     SET group_id = $2,
         user_id = $3,
         name = $4,
         mac_address = $5,
         ip_address = $6::inet,
         adguard_client_name = $7,
         is_active = $8,
         updated_at = now()
     WHERE id = $1
     RETURNING id, group_id, user_id, name, mac_address, host(ip_address) AS ip_address,
               adguard_client_name, force_blackout, is_active, last_seen_at, created_at, updated_at`,
    [id, groupId, userId, name, mac, ip, clientName, isActive]
  );
  if (!updated) throw new DeviceServiceError(500, 'Failed to update device');
  await upsertAdminSighting(userId, ip, mac, id);
  await audit(actorId, 'DEVICE_UPDATED', id, {
    previous: {
      groupId: current.group_id,
      userId: current.user_id,
      name: current.name,
      macAddress: current.mac_address,
      ipAddress: current.ip_address,
      adguardClientName: current.adguard_client_name,
      isActive: current.is_active,
    },
    next: { groupId, userId, name, macAddress: mac, ipAddress: ip, adguardClientName: clientName, isActive },
  });
  const sync = await syncDevicesToAdGuard({ force: false, actorId });
  return { device: updated, sync };
}

export async function deleteDevice(
  actorId: string,
  id: string
): Promise<{ ok: true; sync: DeviceSyncResult }> {
  const current = await getDevice(id);
  if (!current) throw new DeviceServiceError(404, 'Device not found');
  await query(`DELETE FROM devices WHERE id = $1`, [id]);
  await audit(actorId, 'DEVICE_DELETED', id, {
    name: current.name,
    adguardClientName: current.adguard_client_name,
    ownerUserId: current.user_id,
  });
  const sync = await syncDevicesToAdGuard({ force: false, actorId });
  return { ok: true, sync };
}

export interface MacBackfillResult {
  available: boolean;
  resolved: number;
  conflicts: Array<{ deviceId: string; ip: string; mac: string; conflictDeviceId: string }>;
  error?: string;
}

/**
 * Fill null device MACs from OPNsense ARP for active devices with an internal
 * IP. Existing MACs are never overwritten; a MAC belonging to another device is
 * reported as a conflict.
 */
export async function refreshMissingDeviceMacs(): Promise<MacBackfillResult> {
  const devices = await many<{ id: string; ip_address: string }>(
    `SELECT id, host(ip_address) AS ip_address
     FROM devices
     WHERE is_active = true AND mac_address IS NULL AND ip_address IS NOT NULL`
  );
  if (devices.length === 0) return { available: true, resolved: 0, conflicts: [] };

  let entries;
  try {
    entries = await new OpnsenseClient().getArp();
  } catch (err) {
    return { available: false, resolved: 0, conflicts: [], error: (err as Error).message };
  }

  let resolved = 0;
  const conflicts: MacBackfillResult['conflicts'] = [];
  for (const d of devices) {
    const mac = findMacForIp(entries, d.ip_address);
    if (!mac) continue;
    const owner = await one<{ id: string }>(
      `SELECT id FROM devices WHERE mac_address = $1 AND id <> $2`,
      [mac, d.id]
    );
    if (owner) {
      conflicts.push({
        deviceId: d.id,
        ip: d.ip_address,
        mac,
        conflictDeviceId: owner.id,
      });
      continue;
    }
    await query(
      `UPDATE devices SET mac_address = $2, updated_at = now() WHERE id = $1`,
      [d.id, mac]
    );
    await query(
      `UPDATE device_sightings SET mac_address = $2
       WHERE device_id = $1 AND mac_address IS NULL`,
      [d.id, mac]
    );
    resolved += 1;
  }
  return { available: true, resolved, conflicts };
}
