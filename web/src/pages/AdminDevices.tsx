import React, { useEffect, useMemo, useState } from 'react';
import {
  getDevices,
  getDeviceCheck,
  getNetworkStatus,
  saveDevice,
  updateDevice,
  deleteDevice,
  syncDevices,
  syncMacsFromOpnsense,
  syncStateFromAdguard,
  forceBlackout,
  createBypass,
} from '../api';

interface Device {
  id: string;
  group_id: string;
  group_name: string;
  user_id: string | null;
  owner_name: string | null;
  owner_username: string | null;
  name: string;
  mac_address: string | null;
  ip_address: string | null;
  adguard_client_name: string;
  adguard_state: 'blocked' | 'unlocked' | null;
  adguard_state_synced_at: string | null;
  force_blackout: boolean;
  is_active: boolean;
  last_seen_at: string | null;
}

interface UserOption {
  id: string;
  display_name: string;
  username: string | null;
  role: string;
  force_blackout: boolean;
}

interface GroupOption {
  id: string;
  name: string;
  force_blackout: boolean;
}

interface ExternalIp {
  user_id: string;
  ip_address: string;
  last_seen_at: string;
  seen_count: number;
}

interface DeviceForm {
  userId: string;
  groupId: string;
  name: string;
  ip: string;
  mac: string;
  isActive: boolean;
}

const EMPTY_FORM: DeviceForm = {
  userId: '',
  groupId: '',
  name: '',
  ip: '',
  mac: '',
  isActive: true,
};

interface UnblockTarget {
  type: 'user' | 'device';
  id: string;
  label: string;
}

const OPNSENSE_LABEL: Record<string, string> = {
  match: 'MAC matches OPNsense',
  available: 'MAC available in OPNsense',
  mismatch: 'OPNsense MAC differs',
  'not-seen': 'Not in OPNsense ARP',
  'no-ip': 'No internal IP',
  unknown: 'OPNsense unavailable',
};

export default function AdminDevices() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [users, setUsers] = useState<UserOption[]>([]);
  const [groups, setGroups] = useState<GroupOption[]>([]);
  const [externalIps, setExternalIps] = useState<ExternalIp[]>([]);
  const [deviceSync, setDeviceSync] = useState<any>(null);
  const [network, setNetwork] = useState<any>(null);
  const [check, setCheck] = useState<any>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<DeviceForm>(EMPTY_FORM);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<DeviceForm>(EMPTY_FORM);
  const [unblockTarget, setUnblockTarget] = useState<UnblockTarget | null>(null);
  const [bypassDuration, setBypassDuration] = useState('30');
  const [bypassReason, setBypassReason] = useState('');
  const [bypassError, setBypassError] = useState('');

  const load = async () => {
    try {
      const [res, net] = await Promise.all([
        getDevices(),
        getNetworkStatus().catch(() => null),
      ]);
      setDevices(res.devices ?? []);
      setUsers(res.users ?? []);
      setGroups(res.groups ?? []);
      setExternalIps(res.externalIps ?? []);
      setDeviceSync(res.deviceSync ?? null);
      if (net) setNetwork(net);
      setForm((prev) => ({
        ...prev,
        groupId: prev.groupId || res.groups?.[0]?.id || '',
        userId: prev.userId || res.users?.find((u: UserOption) => u.role === 'user')?.id || '',
      }));
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const enforcementByDevice = useMemo(() => {
    const map = new Map<string, any>();
    for (const d of network?.enforcement?.devices ?? []) map.set(d.deviceId, d);
    return map;
  }, [network]);

  const checkByDevice = useMemo(() => {
    const map = new Map<string, any>();
    for (const d of check?.devices ?? []) map.set(d.id, d);
    return map;
  }, [check]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      const res = await saveDevice({
        userId: form.userId || null,
        groupId: form.groupId,
        name: form.name.trim(),
        ipAddress: form.ip.trim() || null,
        macAddress: form.mac.trim() || null,
        isActive: form.isActive,
      });
      setMessage(
        res.sync?.ok
          ? `Added ${res.device?.name ?? 'device'} and synced AdGuard.`
          : `Added ${res.device?.name ?? 'device'}, but AdGuard sync failed: ${res.sync?.error ?? 'unknown error'}`
      );
      setForm((prev) => ({ ...EMPTY_FORM, userId: prev.userId, groupId: prev.groupId, isActive: true }));
      await load();
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (d: Device) => {
    setEditingId(d.id);
    setEditForm({
      userId: d.user_id ?? '',
      groupId: d.group_id,
      name: d.name,
      ip: d.ip_address ?? '',
      mac: d.mac_address ?? '',
      isActive: d.is_active,
    });
  };

  const handleSaveEdit = async (id: string) => {
    setBusy(true);
    setMessage('');
    try {
      const res = await updateDevice(id, {
        userId: editForm.userId || null,
        groupId: editForm.groupId,
        name: editForm.name.trim(),
        ipAddress: editForm.ip.trim() || null,
        macAddress: editForm.mac.trim() || null,
        isActive: editForm.isActive,
      });
      setMessage(
        res.sync?.ok
          ? `Saved ${res.device?.name ?? 'device'} and synced AdGuard.`
          : `Saved ${res.device?.name ?? 'device'}, but AdGuard sync failed: ${res.sync?.error ?? 'unknown error'}`
      );
      setEditingId(null);
      await load();
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (d: Device) => {
    if (!window.confirm(`Remove ${d.name}? Its Habit Hero record and managed AdGuard client will be removed.`)) return;
    setBusy(true);
    setMessage('');
    try {
      const res = await deleteDevice(d.id);
      setMessage(
        res.sync?.ok
          ? `Removed ${d.name}.`
          : `Removed ${d.name}, but AdGuard sync failed: ${res.sync?.error ?? 'unknown error'}`
      );
      await load();
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleBlockToggle = async (enabled: boolean, target: { userId?: string; deviceId?: string }, label: string) => {
    setBusy(true);
    setMessage('');
    try {
      await forceBlackout(enabled, target);
      setMessage(enabled ? `Blocked ${label}.` : `Cleared force-block for ${label}.`);
      await load();
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const openUnblock = (target: UnblockTarget) => {
    setUnblockTarget(target);
    setBypassDuration('30');
    setBypassReason('');
    setBypassError('');
  };

  const handleUnblock = async () => {
    if (!unblockTarget) return;
    setBypassError('');
    try {
      const forever = bypassDuration === 'forever';
      const minutes = forever ? null : Number(bypassDuration);
      const target =
        unblockTarget.type === 'user'
          ? { userId: unblockTarget.id }
          : { deviceId: unblockTarget.id };
      const res = await createBypass(target, minutes, bypassReason);
      setMessage(
        forever
          ? `${unblockTarget.label} unlocked forever (until blocked again).`
          : `${unblockTarget.label} unlocked until ${new Date(res.endsAt).toLocaleTimeString()}`
      );
      setUnblockTarget(null);
      setBypassReason('');
      await load();
    } catch (err: any) {
      setBypassError(err.message);
    }
  };

  const handleCheck = async () => {
    setBusy(true);
    setMessage('');
    try {
      const res = await getDeviceCheck();
      setCheck(res);
      setMessage(
        `Check complete: AdGuard clients ${res.adguardClientsOk ? 'connected' : 'unavailable'}, rules ${
          res.adguardRulesOk ? 'connected' : 'unavailable'
        }, OPNsense ${res.opnsenseOk ? 'connected' : 'unavailable'}.`
      );
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSync = async () => {
    setBusy(true);
    setMessage('');
    try {
      const res = await syncDevices();
      setCheck(res.check);
      setMessage(
        `Synced devices to AdGuard: ${res.sync.added} added, ${res.sync.updated} updated, ${res.sync.deleted} removed` +
          (res.macBackfill?.resolved ? `, ${res.macBackfill.resolved} MAC(s) resolved` : '') +
          '.'
      );
      await load();
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSyncMac = async () => {
    setBusy(true);
    setMessage('');
    try {
      const res = await syncMacsFromOpnsense();
      const conflictCount = res.conflicts?.length ?? 0;
      setMessage(
        `Synced identities from OPNsense: ${res.updated} updated, ${res.unchanged} unchanged` +
          (conflictCount ? `, ${conflictCount} conflict(s): ${res.conflicts
            .map((c: any) => `${c.name} ${c.type} ${c.value}`)
            .join('; ')}` : '') +
          (res.arpAvailable ? '' : ' (ARP unavailable)') +
          (res.leasesAvailable ? '' : ' (leases unavailable)') +
          (res.sync && !res.sync.ok ? `; AdGuard sync warning: ${res.sync.error}` : '')
      );
      await load();
      const checkRes = await getDeviceCheck().catch(() => null);
      if (checkRes) setCheck(checkRes);
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSyncState = async () => {
    setBusy(true);
    setMessage('');
    try {
      const res = await syncStateFromAdguard();
      setMessage(
        `Synced state from AdGuard: ${res.updated} updated, ${res.unchanged} unchanged` +
          ` (${res.blocked} blocked, ${res.unlocked} unlocked).`
      );
      await load();
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const userDevices = (userId: string) => devices.filter((d) => d.user_id === userId);
  const unblockTargets: UnblockTarget[] = [
    ...users.map((u) => ({ type: 'user' as const, id: u.id, label: `All devices of ${u.display_name}` })),
    ...devices.map((d) => ({ type: 'device' as const, id: d.id, label: `Device: ${d.name}` })),
  ];

  return (
    <div className="max-w-4xl mx-auto p-4 space-y-4">
      <div className="flex flex-wrap justify-between items-start gap-2">
        <div>
          <h1 className="text-2xl font-bold">Devices</h1>
          <p className="text-sm text-gray-500">
            Habit Hero owns devices and configures AdGuard clients named <code>hh-&lt;device&gt;</code>.
            Internal IPs get their MAC from OPNsense; external login IPs are recorded only.
          </p>
        </div>
        <div className="flex gap-2">
          <button onClick={handleSyncMac} disabled={busy} className="btn btn-secondary text-sm">Sync MAC from OPNsense</button>
          <button onClick={handleSyncState} disabled={busy} className="btn btn-secondary text-sm">Sync State from AdGuard</button>
          <button onClick={handleCheck} disabled={busy} className="btn btn-secondary text-sm">Check devices</button>
          <button onClick={handleSync} disabled={busy} className="btn btn-primary text-sm">Sync devices to AdGuard</button>
        </div>
      </div>

      {message && <div className="card"><p className="text-sm font-medium">{message}</p></div>}

      <div className="card">
        <h2 className="text-lg font-bold mb-2">Status</h2>
        <div className="grid grid-cols-2 gap-2 text-sm">
          <span className={network?.adguardOk ? 'text-green-600' : 'text-red-600'}>
            AdGuard: {network?.adguardOk ? 'Connected' : 'Unreachable'}
          </span>
          <span className={network?.opnsenseOk ? 'text-green-600' : 'text-red-600'}>
            OPNsense: {network?.opnsenseOk ? 'Connected' : 'Unreachable'}
          </span>
        </div>
        <p className="text-xs text-gray-500 mt-2">
          {deviceSync?.at
            ? deviceSync.ok
              ? `Devices last synced ${new Date(deviceSync.at).toLocaleString()} ✓`
              : `Device sync failed: ${deviceSync.error}`
            : 'No device sync has run in this server process.'}
          {check?.checkedAt && ` · Last check: ${new Date(check.checkedAt).toLocaleString()}`}
        </p>
        {check && (
          <div className="text-xs mt-2 space-y-1">
            <p>
              Rules: {check.rulesInSync === true ? 'in sync' : check.rulesInSync === false ? 'drifted' : 'unknown'}
              {' · '}
              Managed clients: {check.orphanClients?.length ?? 0} orphan(s)
            </p>
            {check.orphanClients?.length > 0 && (
              <p className="text-red-600">Orphan clients: {check.orphanClients.map((c: any) => c.name).join(', ')}</p>
            )}
            {check.conflicts?.length > 0 && (
              <p className="text-red-600">
                Conflicts: {check.conflicts.map((c: any) =>
                  c.type === 'duplicate-ip'
                    ? `Duplicate IP ${c.ip} (${c.deviceIds.length} devices)`
                    : `AdGuard client "${c.conflictingClientName}" already uses ${c.id} (blocks ${c.deviceName})`
                ).join('; ')}
              </p>
            )}
          </div>
        )}
      </div>

      <div className="card">
        <h2 className="text-lg font-bold mb-2">Users &amp; External IPs</h2>
        <p className="text-xs text-gray-500 mb-2">
          External IPs are recorded from web logins. They are never looked up in OPNsense and never added to AdGuard.
          Block all / Unblock all applies to every device owned by that user.
        </p>
        <div className="space-y-3">
          {users.map((u) => {
            const ips = externalIps.filter((s) => s.user_id === u.id);
            const owned = userDevices(u.id);
            return (
              <div key={u.id} className="bg-gray-50 rounded-lg p-3">
                <div className="flex flex-wrap justify-between gap-2 items-start">
                  <div>
                    <p className="font-medium">
                      {u.display_name}
                      {u.username && <span className="text-xs text-gray-500 font-normal"> @{u.username}</span>}
                      <span className="ml-2 text-xs text-gray-500">{u.role}</span>
                    </p>
                    <p className="text-xs text-gray-500">
                      {owned.length} device{owned.length === 1 ? '' : 's'}
                      {ips.length === 0
                        ? ' · no external IP recorded'
                        : ` · external: ${ips.map((s) => `${s.ip_address} (${new Date(s.last_seen_at).toLocaleString()})`).join(', ')}`}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {u.force_blackout && (
                      <span className="text-xs px-2 py-0.5 rounded bg-red-100 text-red-800">Blocked (all devices)</span>
                    )}
                    <button
                      onClick={() => handleBlockToggle(true, { userId: u.id }, `all devices of ${u.display_name}`)}
                      disabled={busy}
                      className="btn btn-danger text-xs"
                    >
                      Block all
                    </button>
                    <button
                      onClick={() => openUnblock({ type: 'user', id: u.id, label: `All devices of ${u.display_name}` })}
                      disabled={busy}
                      className="btn btn-secondary text-xs"
                    >
                      Unblock all
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="card">
        <h2 className="text-lg font-bold mb-2">Registered Devices</h2>
        <div className="space-y-2">
          {devices.map((d) => {
            const enf = enforcementByDevice.get(d.id);
            const chk = checkByDevice.get(d.id);
            const isEditing = editingId === d.id;
            return (
              <div key={d.id} className="bg-gray-50 rounded-lg p-3 space-y-2">
                {isEditing ? (
                  <div className="space-y-2">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        className="border rounded-lg px-2 py-1 text-sm"
                        value={editForm.name}
                        onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                        placeholder="Device name"
                      />
                      <select
                        className="border rounded-lg px-2 py-1 text-sm"
                        value={editForm.userId}
                        onChange={(e) => setEditForm({ ...editForm, userId: e.target.value })}
                      >
                        <option value="">Unassigned</option>
                        {users.map((u) => (
                          <option key={u.id} value={u.id}>{u.display_name}</option>
                        ))}
                      </select>
                      <select
                        className="border rounded-lg px-2 py-1 text-sm"
                        value={editForm.groupId}
                        onChange={(e) => setEditForm({ ...editForm, groupId: e.target.value })}
                      >
                        {groups.map((g) => (
                          <option key={g.id} value={g.id}>{g.name}</option>
                        ))}
                      </select>
                      <input
                        className="border rounded-lg px-2 py-1 text-sm"
                        value={editForm.ip}
                        onChange={(e) => setEditForm({ ...editForm, ip: e.target.value })}
                        placeholder="Internal IP (10.x / 172.16-31.x / 192.168.x)"
                      />
                      <input
                        className="border rounded-lg px-2 py-1 text-sm"
                        value={editForm.mac}
                        onChange={(e) => setEditForm({ ...editForm, mac: e.target.value })}
                        placeholder="MAC (optional; blank = detect from OPNsense)"
                      />
                      <label className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={editForm.isActive}
                          onChange={(e) => setEditForm({ ...editForm, isActive: e.target.checked })}
                        />
                        Active (managed in AdGuard)
                      </label>
                    </div>
                    <div className="flex gap-2">
                      <button onClick={() => handleSaveEdit(d.id)} disabled={busy} className="btn btn-primary text-xs">Save</button>
                      <button onClick={() => setEditingId(null)} className="btn btn-secondary text-xs">Cancel</button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap justify-between items-start gap-2">
                      <div>
                        <p className="font-medium">
                          {d.name}
                          {!d.is_active && (
                            <span className="ml-2 text-xs bg-gray-200 text-gray-600 px-2 py-0.5 rounded">inactive</span>
                          )}
                          {d.force_blackout && (
                            <span className="ml-2 text-xs bg-red-100 text-red-800 px-2 py-0.5 rounded">Force-blocked</span>
                          )}
                          {d.adguard_state && (
                            <span className={`ml-2 text-xs px-2 py-0.5 rounded ${
                              d.adguard_state === 'blocked'
                                ? 'bg-red-100 text-red-800'
                                : 'bg-green-100 text-green-800'
                            }`}>
                              AdGuard: {d.adguard_state === 'blocked' ? 'Blocked' : 'Unlocked'}
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-gray-500">
                          Owner: {d.owner_name ?? d.owner_username ?? 'Unassigned'} · Group: {d.group_name}
                          {d.mac_address && ` · MAC: ${d.mac_address}`}
                          {d.ip_address && ` · IP: ${d.ip_address}`}
                        </p>
                        <p className="text-xs text-gray-500">
                          AdGuard client: <code>{d.adguard_client_name}</code>
                          {d.adguard_state_synced_at && ` · state synced ${new Date(d.adguard_state_synced_at).toLocaleString()}`}
                          {d.last_seen_at && ` · last login seen ${new Date(d.last_seen_at).toLocaleString()}`}
                        </p>
                        {enf && (
                          <p className="text-xs text-gray-600 mt-1">
                            <span className={`font-medium ${enf.blocked ? 'text-red-700' : 'text-green-700'}`}>
                              {enf.blocked ? 'Blocked' : 'Unlocked'}
                            </span>
                            {' · '}{enf.detail}
                          </p>
                        )}
                        {chk && (
                          <p className="text-xs text-gray-500 mt-1">
                            Client: {chk.adguardClient.status}
                            {chk.adguardClient.conflictWith && ` (conflicts with "${chk.adguardClient.conflictWith}")`}
                            {' · '}Rules: {chk.rules.status}
                            {' · '}OPNsense: {OPNSENSE_LABEL[chk.opnsense.status] ?? chk.opnsense.status}
                            {chk.opnsense.arpMac && ` (${chk.opnsense.arpMac})`}
                          </p>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {d.force_blackout ? (
                          <button
                            onClick={() => handleBlockToggle(false, { deviceId: d.id }, d.name)}
                            disabled={busy}
                            className="btn btn-secondary text-xs"
                          >
                            Clear block
                          </button>
                        ) : (
                          <button
                            onClick={() => handleBlockToggle(true, { deviceId: d.id }, d.name)}
                            disabled={busy}
                            className="btn btn-danger text-xs"
                          >
                            Block
                          </button>
                        )}
                        <button
                          onClick={() => openUnblock({ type: 'device', id: d.id, label: `Device ${d.name}` })}
                          disabled={busy}
                          className="btn btn-success text-xs"
                        >
                          Unblock
                        </button>
                        <button onClick={() => startEdit(d)} disabled={busy} className="btn btn-secondary text-xs">Edit</button>
                        <button onClick={() => handleDelete(d)} disabled={busy} className="btn btn-secondary text-xs">Remove</button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            );
          })}
          {devices.length === 0 && <p className="text-sm text-gray-500">No devices registered.</p>}
        </div>
      </div>

      <div className="card">
        <h2 className="text-lg font-bold mb-2">Add Device / Configure IP</h2>
        <form onSubmit={handleAdd} className="space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <select
              className="border rounded-lg px-2 py-2 text-sm"
              value={form.userId}
              onChange={(e) => setForm({ ...form, userId: e.target.value })}
            >
              <option value="">Unassigned</option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>{u.display_name}</option>
              ))}
            </select>
            <select
              className="border rounded-lg px-2 py-2 text-sm"
              value={form.groupId}
              onChange={(e) => setForm({ ...form, groupId: e.target.value })}
            >
              {groups.map((g) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
            <input
              className="border rounded-lg px-2 py-2 text-sm"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="Device name (used for the hh- AdGuard client)"
              required
            />
            <input
              className="border rounded-lg px-2 py-2 text-sm"
              value={form.ip}
              onChange={(e) => setForm({ ...form, ip: e.target.value })}
              placeholder="Internal IP (optional; 10.x / 172.16-31.x / 192.168.x)"
            />
            <input
              className="border rounded-lg px-2 py-2 text-sm"
              value={form.mac}
              onChange={(e) => setForm({ ...form, mac: e.target.value })}
              placeholder="MAC (optional; blank = detect from OPNsense)"
            />
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.isActive}
                onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
              />
              Active (managed in AdGuard)
            </label>
          </div>
          <button type="submit" disabled={busy || !form.name.trim() || !form.groupId} className="btn btn-primary text-sm">
            Add device
          </button>
        </form>
      </div>

      {unblockTarget && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
        >
          <div className="card bg-white w-full max-w-md max-h-[90vh] overflow-y-auto">
            <h3 className="font-bold mb-2">Unblock {unblockTarget.label}</h3>
            <div className="space-y-2">
              <select
                value={`${unblockTarget.type}:${unblockTarget.id}`}
                onChange={(e) => {
                  const [type, ...rest] = e.target.value.split(':');
                  const id = rest.join(':');
                  const found = unblockTargets.find((t) => t.type === type && t.id === id);
                  if (found) setUnblockTarget(found);
                }}
                className="w-full border rounded-lg px-3 py-2 text-sm"
              >
                <optgroup label="All devices of a user">
                  {unblockTargets.filter((t) => t.type === 'user').map((t) => (
                    <option key={`user:${t.id}`} value={`user:${t.id}`}>{t.label}</option>
                  ))}
                </optgroup>
                <optgroup label="One device">
                  {unblockTargets.filter((t) => t.type === 'device').map((t) => (
                    <option key={`device:${t.id}`} value={`device:${t.id}`}>{t.label}</option>
                  ))}
                </optgroup>
              </select>
              <select value={bypassDuration} onChange={(e) => setBypassDuration(e.target.value)} className="w-full border rounded-lg px-3 py-2 text-sm">
                <option value="15">15 minutes</option>
                <option value="30">30 minutes</option>
                <option value="60">1 hour</option>
                <option value="180">3 hours</option>
                <option value="360">6 hours</option>
                <option value="720">12 hours</option>
                <option value="forever">Forever (do not block again)</option>
              </select>
              <input
                type="text"
                value={bypassReason}
                onChange={(e) => setBypassReason(e.target.value)}
                placeholder="Reason (optional, e.g. online class)"
                className="w-full border rounded-lg px-3 py-2 text-sm"
                autoFocus
              />
              {bypassError && <p role="alert" className="text-sm text-red-600 font-medium">{bypassError}</p>}
              <p className="text-xs text-gray-500">
                An individually force-blocked device stays blocked until its own block is cleared.
              </p>
              <div className="flex gap-2">
                <button onClick={handleUnblock} className="btn btn-primary flex-1 text-sm">Activate</button>
                <button
                  onClick={() => { setBypassError(''); setUnblockTarget(null); }}
                  className="btn btn-secondary flex-1 text-sm"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
