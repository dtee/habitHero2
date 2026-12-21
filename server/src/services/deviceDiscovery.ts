/**
 * Login IP capture and device discovery.
 *
 * Every successful login records a per-user IP sighting. A first-time internal
 * LAN sighting triggers a background OPNsense ARP lookup to resolve the MAC,
 * then creates/updates an owned device and lets the normal device sync push
 * the `hh-` AdGuard client and rules. Failures never affect the login.
 */
import { pool, query } from '../db/pool.js';
import { classifyIp, generateClientName, normalizeIp, normalizeMac } from './deviceIdentity.js';
import { OpnsenseClient, findMacForIp } from './opnsense.js';
import { syncDevicesToAdGuard } from '../enforcement/deviceSync.js';

export interface LoginUser {
  id: string;
  displayName: string;
}

export interface SightedIp {
  ip: string;
  scope: 'internal' | 'external';
  isLoopback: boolean;
  isLan: boolean;
}

export interface SightingResult extends SightedIp {
  firstSeen: boolean;
}

export interface MatchCandidateRow {
  id: string;
  user_id: string | null;
  mac_address: string | null;
  ip_address: string | null;
}

export type SightingDecision =
  | { action: 'create'; reason: 'no-match' }
  | {
      action: 'update';
      targetDeviceId: string;
      claimOwner: boolean;
      setMac: string | null;
    }
  | { action: 'conflict'; targetDeviceId: string; reason: string };

/**
 * Pure identity-matching decision used by discovery.
 * Precedence: MAC match, then the user's device at the IP, then an unowned
 * device at the IP. Ownership is never stolen and an existing MAC is never
 * silently overwritten.
 */
export function planSightingDevice(params: {
  userId: string;
  mac: string | null;
  byMac?: MatchCandidateRow;
  byUserIp?: MatchCandidateRow;
  byUnownedIp?: MatchCandidateRow;
}): SightingDecision {
  const candidate = params.byMac ?? params.byUserIp ?? params.byUnownedIp;
  if (!candidate) return { action: 'create', reason: 'no-match' };

  const storedMac = normalizeMac(candidate.mac_address);
  if (candidate.user_id && candidate.user_id !== params.userId) {
    return {
      action: 'conflict',
      targetDeviceId: candidate.id,
      reason: 'Device belongs to another user',
    };
  }
  if (storedMac && params.mac && storedMac !== params.mac) {
    return {
      action: 'conflict',
      targetDeviceId: candidate.id,
      reason: 'OPNsense MAC differs from the stored device MAC',
    };
  }
  return {
    action: 'update',
    targetDeviceId: candidate.id,
    claimOwner: !candidate.user_id,
    setMac: params.mac ?? storedMac ?? null,
  };
}

async function chooseGroupId(
  client: import('pg').PoolClient,
  userId: string
): Promise<string | null> {
  const existing = await client.query<{ group_id: string }>(
    `SELECT group_id FROM devices
     WHERE user_id = $1
     ORDER BY created_at
     LIMIT 1`,
    [userId]
  );
  if (existing.rows[0]) return existing.rows[0].group_id;
  const first = await client.query<{ id: string }>(
    `SELECT id FROM device_groups ORDER BY name LIMIT 1`
  );
  return first.rows[0]?.id ?? null;
}

function deviceDisplayName(hostname: string | null, userDisplayName: string): string {
  const base =
    hostname && hostname.trim()
      ? hostname.trim()
      : `${userDisplayName || 'User'} device`;
  return base.slice(0, 80);
}

/** Resolve a MAC for an internal LAN IP from OPNsense. Never throws. */
export async function lookupArpForIp(
  ip: string
): Promise<{ mac: string | null; hostname: string | null; available: boolean }> {
  try {
    const entries = await new OpnsenseClient().getArp();
    const mac = findMacForIp(entries, ip);
    const entry = entries.find((e) => !e.expired && e.ip === normalizeIp(ip));
    return { mac, hostname: entry?.hostname ?? null, available: true };
  } catch (err) {
    console.warn('OPNsense ARP lookup failed:', (err as Error).message);
    return { mac: null, hostname: null, available: false };
  }
}

async function registerInternalDevice(input: {
  userId: string;
  displayName: string;
  ip: string;
  mac: string | null;
  hostname: string | null;
}): Promise<{ deviceId: string | null; changed: boolean; conflict?: string }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize device registration across logins and server instances.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('habit-hero-device-registration'))`);

    const byMac = input.mac
      ? (
          await client.query<MatchCandidateRow>(
            `SELECT id, user_id, mac_address, host(ip_address) AS ip_address
             FROM devices WHERE mac_address = $1`,
            [input.mac]
          )
        ).rows[0]
      : undefined;
    const byUserIp = (
      await client.query<MatchCandidateRow>(
        `SELECT id, user_id, mac_address, host(ip_address) AS ip_address
         FROM devices WHERE ip_address = $1::inet AND user_id = $2
         ORDER BY created_at LIMIT 1`,
        [input.ip, input.userId]
      )
    ).rows[0];
    const byUnownedIp = (
      await client.query<MatchCandidateRow>(
        `SELECT id, user_id, mac_address, host(ip_address) AS ip_address
         FROM devices WHERE ip_address = $1::inet AND user_id IS NULL
         ORDER BY created_at LIMIT 1`,
        [input.ip]
      )
    ).rows[0];

    const decision = planSightingDevice({
      userId: input.userId,
      mac: input.mac,
      byMac,
      byUserIp,
      byUnownedIp,
    });

    let deviceId: string | null = null;
    let changed = false;
    let conflict: string | undefined;

    if (decision.action === 'create') {
      const groupId = await chooseGroupId(client, input.userId);
      if (!groupId) {
        throw new Error('No device group configured');
      }
      const namesRes = await client.query<{ adguard_client_name: string }>(
        `SELECT adguard_client_name FROM devices`
      );
      const name = deviceDisplayName(input.hostname, input.displayName);
      const clientName = generateClientName(
        name,
        namesRes.rows.map((r) => r.adguard_client_name)
      );
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO devices
           (group_id, user_id, name, mac_address, ip_address, adguard_client_name, last_seen_at)
         VALUES ($1, $2, $3, $4, $5::inet, $6, now())
         RETURNING id`,
        [groupId, input.userId, name, input.mac, input.ip, clientName]
      );
      deviceId = inserted.rows[0].id;
      changed = true;
    } else if (decision.action === 'update') {
      deviceId = decision.targetDeviceId;
      await client.query(
        `UPDATE devices
         SET user_id = COALESCE(user_id, $2),
             mac_address = COALESCE($3, mac_address),
             ip_address = $4::inet,
             last_seen_at = now(),
             updated_at = now()
         WHERE id = $1`,
        [deviceId, input.userId, decision.setMac, input.ip]
      );
      changed = true;
    } else {
      deviceId = decision.targetDeviceId;
      conflict = decision.reason;
    }

    await client.query(
      `UPDATE device_sightings
       SET mac_address = COALESCE($3, mac_address),
           device_id = COALESCE(device_id, $4)
       WHERE user_id = $1 AND ip_address = $2::inet`,
      [input.userId, input.ip, input.mac, deviceId]
    );

    await client.query('COMMIT');
    return { deviceId, changed, conflict };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function discoverDeviceForSighting(input: {
  userId: string;
  displayName: string;
  ip: string;
}): Promise<void> {
  const cls = classifyIp(input.ip);
  if (!cls?.isLan) return;

  const arp = await lookupArpForIp(input.ip);
  const result = await registerInternalDevice({
    userId: input.userId,
    displayName: input.displayName,
    ip: input.ip,
    mac: arp.mac,
    hostname: arp.hostname,
  });
  if (result.changed) {
    await syncDevicesToAdGuard({ force: false });
  }
}

/**
 * Record a login IP sighting and schedule first-time internal discovery.
 * Never throws to the caller (login must keep working).
 */
export async function recordLoginSighting(
  user: LoginUser,
  rawIp: string | null | undefined
): Promise<SightingResult | null> {
  const ip = normalizeIp(rawIp ?? null);
  const cls = classifyIp(ip);
  if (!ip || !cls) return null;

  try {
    const res = await query<{ first_seen: boolean }>(
      `INSERT INTO device_sightings
         (user_id, ip_address, ip_scope, is_loopback, source, first_seen_at, last_seen_at, seen_count)
       VALUES ($1, $2::inet, $3, $4, 'LOGIN', now(), now(), 1)
       ON CONFLICT (user_id, ip_address) DO UPDATE SET
         last_seen_at = now(),
         seen_count = device_sightings.seen_count + 1,
         ip_scope = EXCLUDED.ip_scope,
         is_loopback = EXCLUDED.is_loopback
       RETURNING (xmax = 0) AS first_seen`,
      [user.id, ip, cls.scope, cls.isLoopback]
    );
    const firstSeen = res.rows[0]?.first_seen === true;
    if (firstSeen && cls.isLan) {
      // Background: OPNsense/AdGuard must never delay or fail the login.
      void discoverDeviceForSighting({ userId: user.id, displayName: user.displayName, ip }).catch(
        (err) => console.error('Background device discovery failed:', (err as Error).message)
      );
    }
    return { ip, scope: cls.scope, isLoopback: cls.isLoopback, isLan: cls.isLan, firstSeen };
  } catch (err) {
    console.error('Login IP capture failed:', (err as Error).message);
    return null;
  }
}
