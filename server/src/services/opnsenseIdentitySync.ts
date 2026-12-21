/**
 * "Sync MAC from OPNsense": pull OPNsense's static/DHCP lease and ARP identity
 * mappings into Habit Hero devices.
 *
 * Rules:
 *   - If a device has a MAC and OPNsense maps that MAC to an internal LAN IP,
 *     update the device's IP to that mapped IP.
 *   - Else if a device has an IP and OPNsense maps that IP to a MAC, update the
 *     device's MAC.
 *   - Static leases are preferred over dynamic leases/ARP. Only RFC1918 IPv4
 *     addresses are used.
 *   - Never overwrite another HH device's IP/MAC; report a conflict instead.
 */
import { many, query } from '../db/pool.js';
import { classifyIp, normalizeIp, normalizeMac } from './deviceIdentity.js';
import { OpnsenseClient, type ArpEntry, type DhcpLeaseEntry } from './opnsense.js';
import { syncDevicesToAdGuard, type DeviceSyncResult } from '../enforcement/deviceSync.js';

export interface IdentitySyncDevice {
  id: string;
  name: string;
  mac_address: string | null;
  ip_address: string | null;
}

export interface IdentitySyncSource {
  arp: ArpEntry[];
  leases: DhcpLeaseEntry[];
}

export interface IdentitySyncChange {
  deviceId: string;
  name: string;
  oldMac: string | null;
  oldIp: string | null;
  newMac: string | null;
  newIp: string | null;
  sources: string[];
}

export interface IdentitySyncConflict {
  deviceId: string;
  name: string;
  type: 'ip-in-use' | 'mac-in-use';
  value: string;
  ownedByDeviceId: string;
}

export interface IdentitySyncPlan {
  changes: IdentitySyncChange[];
  conflicts: IdentitySyncConflict[];
  unchanged: number;
}

function isLanIp(ip: string | null): string | null {
  if (!ip) return null;
  const normalized = normalizeIp(ip);
  if (!normalized) return null;
  return classifyIp(normalized)?.isLan ? normalized : null;
}

export function planOpnsenseIdentitySync(
  devices: IdentitySyncDevice[],
  source: IdentitySyncSource
): IdentitySyncPlan {
  const ipByMac = new Map<string, { ip: string; source: string }>();
  const macByIp = new Map<string, { mac: string; source: string }>();

  // ARP first (online clients), then leases (dynamic), then static leases override.
  for (const entry of source.arp) {
    if (entry.expired) continue;
    const ip = isLanIp(entry.ip);
    const mac = normalizeMac(entry.mac);
    if (!ip || !mac) continue;
    if (!ipByMac.has(mac)) ipByMac.set(mac, { ip, source: 'arp' });
    if (!macByIp.has(ip)) macByIp.set(ip, { mac, source: 'arp' });
  }
  for (const lease of source.leases) {
    if ((lease.type || '').toLowerCase() === 'static') continue;
    const ip = isLanIp(lease.ip);
    const mac = normalizeMac(lease.mac);
    if (!ip || !mac) continue;
    if (!ipByMac.has(mac)) ipByMac.set(mac, { ip, source: 'dhcp-lease' });
    if (!macByIp.has(ip)) macByIp.set(ip, { mac, source: 'dhcp-lease' });
  }
  for (const lease of source.leases) {
    if ((lease.type || '').toLowerCase() !== 'static') continue;
    const ip = isLanIp(lease.ip);
    const mac = normalizeMac(lease.mac);
    if (!ip || !mac) continue;
    ipByMac.set(mac, { ip, source: 'static-lease' });
    macByIp.set(ip, { mac, source: 'static-lease' });
  }

  const macOwner = new Map<string, string>();
  const ipOwner = new Map<string, string>();
  for (const d of devices) {
    const mac = normalizeMac(d.mac_address);
    const ip = normalizeIp(d.ip_address);
    if (mac && !macOwner.has(mac)) macOwner.set(mac, d.id);
    if (ip && !ipOwner.has(ip)) ipOwner.set(ip, d.id);
  }

  const changes: IdentitySyncChange[] = [];
  const conflicts: IdentitySyncConflict[] = [];
  let unchanged = 0;

  const ordered = [...devices].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  for (const d of ordered) {
    const oldMac = normalizeMac(d.mac_address);
    const oldIp = normalizeIp(d.ip_address);
    let newMac = oldMac;
    let newIp = oldIp;
    const sources: string[] = [];

    let matchedByMac = false;
    if (oldMac) {
      const mapped = ipByMac.get(oldMac);
      if (mapped) {
        matchedByMac = true;
        if (mapped.ip !== oldIp) {
          newIp = mapped.ip;
          sources.push(`IP from ${mapped.source} (matched MAC)`);
        }
      }
    }
    if (!matchedByMac && oldIp) {
      const mapped = macByIp.get(oldIp);
      if (mapped && mapped.mac !== oldMac) {
        newMac = mapped.mac;
        sources.push(`MAC from ${mapped.source} (matched IP)`);
      }
    }

    if (newMac === oldMac && newIp === oldIp) {
      unchanged += 1;
      continue;
    }

    if (newIp !== oldIp && newIp) {
      const owner = ipOwner.get(newIp);
      if (owner && owner !== d.id) {
        conflicts.push({
          deviceId: d.id,
          name: d.name,
          type: 'ip-in-use',
          value: newIp,
          ownedByDeviceId: owner,
        });
        continue;
      }
    }
    if (newMac !== oldMac && newMac) {
      const owner = macOwner.get(newMac);
      if (owner && owner !== d.id) {
        conflicts.push({
          deviceId: d.id,
          name: d.name,
          type: 'mac-in-use',
          value: newMac,
          ownedByDeviceId: owner,
        });
        continue;
      }
    }

    if (oldMac && macOwner.get(oldMac) === d.id) macOwner.delete(oldMac);
    if (oldIp && ipOwner.get(oldIp) === d.id) ipOwner.delete(oldIp);
    if (newMac) macOwner.set(newMac, d.id);
    if (newIp) ipOwner.set(newIp, d.id);
    changes.push({ deviceId: d.id, name: d.name, oldMac, oldIp, newMac, newIp, sources });
  }

  return { changes, conflicts, unchanged };
}

export interface MacSyncFromOpnsenseResult {
  ok: boolean;
  error?: string;
  arpAvailable: boolean;
  leasesAvailable: boolean;
  updated: number;
  unchanged: number;
  changes: IdentitySyncChange[];
  conflicts: IdentitySyncConflict[];
  sync?: DeviceSyncResult;
}

export async function syncMacsFromOpnsense(
  actorId: string | null
): Promise<MacSyncFromOpnsenseResult> {
  const devices = await many<IdentitySyncDevice>(
    `SELECT id, name, mac_address, host(ip_address) AS ip_address
     FROM devices
     ORDER BY name`
  );
  const opnsense = new OpnsenseClient();
  const [arpRes, leasesRes] = await Promise.allSettled([
    opnsense.getArp(),
    opnsense.getDhcpLeases(),
  ]);
  const arpAvailable = arpRes.status === 'fulfilled';
  const leasesAvailable = leasesRes.status === 'fulfilled';
  if (!arpAvailable && !leasesAvailable) {
    const arpError = arpRes.status === 'rejected' ? (arpRes.reason as Error).message : '';
    const leaseError = leasesRes.status === 'rejected' ? (leasesRes.reason as Error).message : '';
    return {
      ok: false,
      error: `Could not read OPNsense ARP/leases: ${[arpError, leaseError].filter(Boolean).join('; ')}`,
      arpAvailable,
      leasesAvailable,
      updated: 0,
      unchanged: 0,
      changes: [],
      conflicts: [],
    };
  }

  const plan = planOpnsenseIdentitySync(devices, {
    arp: arpAvailable ? arpRes.value : [],
    leases: leasesAvailable ? leasesRes.value : [],
  });

  const applied: IdentitySyncChange[] = [];
  const conflicts = [...plan.conflicts];
  for (const change of plan.changes) {
    try {
      await query(
        `UPDATE devices
         SET mac_address = $2, ip_address = $3::inet, updated_at = now()
         WHERE id = $1`,
        [change.deviceId, change.newMac, change.newIp]
      );
      if (change.newMac) {
        await query(
          `UPDATE device_sightings SET mac_address = $2, device_id = $1
           WHERE device_id = $1 AND (mac_address IS NULL OR mac_address <> $2)`,
          [change.deviceId, change.newMac]
        );
      }
      applied.push(change);
    } catch (err) {
      conflicts.push({
        deviceId: change.deviceId,
        name: change.name,
        type: 'ip-in-use',
        value: (err as Error).message,
        ownedByDeviceId: '',
      });
    }
  }

  try {
    await query(
      `INSERT INTO audit_logs (actor_id, action, target, detail_json)
       VALUES ($1, 'DEVICE_IDENTITY_SYNC', 'opnsense', $2)`,
      [
        actorId,
        JSON.stringify({
          updated: applied.length,
          unchanged: plan.unchanged,
          conflicts,
          changes: applied,
          arpAvailable,
          leasesAvailable,
        }),
      ]
    );
  } catch (err) {
    console.error('OPNsense identity sync audit failed:', (err as Error).message);
  }

  let sync: DeviceSyncResult | undefined;
  if (applied.length > 0) {
    sync = await syncDevicesToAdGuard({ force: false, actorId });
  }

  return {
    ok: true,
    arpAvailable,
    leasesAvailable,
    updated: applied.length,
    unchanged: plan.unchanged,
    changes: applied,
    conflicts,
    sync,
  };
}
