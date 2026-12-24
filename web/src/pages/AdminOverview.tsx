import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  getSubmissions,
  approveSubmission,
  rejectSubmission,
  getNetworkStatus,
  createBypass,
  getDevices,
  forceBlackout,
  syncAdguard,
} from '../api';
import WorkLineItem from '../components/WorkLineItem';

interface BypassTarget {
  type: 'user' | 'device';
  id: string;
  label: string;
}

export default function AdminOverview() {
  const [submissions, setSubmissions] = useState<any[]>([]);
  const [network, setNetwork] = useState<any>(null);
  const [deviceData, setDeviceData] = useState<any>({ users: [], devices: [] });
  const [bypassModal, setBypassModal] = useState(false);
  const [bypassTarget, setBypassTarget] = useState<BypassTarget | null>(null);
  const [bypassDuration, setBypassDuration] = useState('30');
  const [bypassReason, setBypassReason] = useState('');
  const [bypassError, setBypassError] = useState('');
  const [forceBusy, setForceBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [reviewModal, setReviewModal] = useState<{ type: 'adjust' | 'reject'; item: any } | null>(null);
  const [awardedInput, setAwardedInput] = useState('');
  const [reviewNote, setReviewNote] = useState('');
  const [reviewError, setReviewError] = useState('');
  const [reviewBusy, setReviewBusy] = useState(false);

  const anyGroupForce =
    (network?.groups ?? []).some((g: any) => g.forceBlackout) ||
    (network?.enforcement?.devices?.some((d: any) => d.kind === 'force_group') ?? false);

  const refreshNetwork = async () => {
    try {
      const res = await getNetworkStatus();
      setNetwork(res);
    } catch (err: any) { setMessage(`Error: ${err.message}`); }
  };

  const refreshDeviceData = async () => {
    try {
      const res = await getDevices();
      setDeviceData({ users: res.users ?? [], devices: res.devices ?? [] });
    } catch {
      /* keep prior list */
    }
  };

  useEffect(() => {
    getSubmissions().then(res => setSubmissions(res.submissions)).catch(console.error);
    getNetworkStatus().then(setNetwork).catch(console.error);
    refreshDeviceData();
  }, []);

  const removeSubmission = (id: string) => {
    setSubmissions((prev) => prev.filter((s) => s.id !== id));
  };

  const handleApprove = async (item: any) => {
    try {
      const res = await approveSubmission(item.id);
      setMessage(`Approved for ${res.credits} credits.`);
      removeSubmission(item.id);
    } catch (err: any) { setMessage(err.message); }
  };

  const openAdjust = (item: any) => {
    setReviewModal({ type: 'adjust', item });
    setAwardedInput(String(item.creditsCalculated));
    setReviewNote('');
    setReviewError('');
  };

  const openReject = (item: any) => {
    setReviewModal({ type: 'reject', item });
    setReviewNote('');
    setReviewError('');
  };

  const submitReview = async () => {
    if (!reviewModal) return;
    setReviewError('');
    const { type, item } = reviewModal;
    if (type === 'adjust') {
      const n = Number(awardedInput);
      if (!Number.isInteger(n) || n < 0) {
        setReviewError('Awarded credits must be a non-negative whole number');
        return;
      }
      if (n !== item.creditsCalculated && !reviewNote.trim()) {
        setReviewError('A parent note is required when changing the awarded credits');
        return;
      }
    } else if (!reviewNote.trim()) {
      setReviewError('A parent note is required to reject an item');
      return;
    }
    setReviewBusy(true);
    try {
      if (type === 'adjust') {
        const n = Number(awardedInput);
        const res = await approveSubmission(item.id, {
          awardedCredits: n,
          note: reviewNote.trim() || undefined,
        });
        setMessage(res.status === 'Adjusted' ? `Adjusted to ${res.credits} credits.` : `Approved for ${res.credits} credits.`);
      } else {
        await rejectSubmission(item.id, reviewNote.trim());
        setMessage('Rejected with a parent note.');
      }
      removeSubmission(item.id);
      setReviewModal(null);
    } catch (err: any) {
      setReviewError(err.message);
    } finally {
      setReviewBusy(false);
    }
  };

  const targets = [
    ...(deviceData.users ?? []).map((u: any) => ({
      type: 'user' as const,
      id: u.id,
      label: `All devices of ${u.display_name}`,
    })),
    ...(deviceData.devices ?? []).map((d: any) => ({
      type: 'device' as const,
      id: d.id,
      label: `Device: ${d.name}`,
    })),
  ];

  const openBypass = (target?: BypassTarget) => {
    setBypassError('');
    setBypassReason('');
    setBypassDuration('30');
    setBypassTarget(target ?? targets[0] ?? null);
    setBypassModal(true);
  };

  const handleBypass = async () => {
    setBypassError('');
    if (!bypassTarget) {
      setBypassError('Choose a user or device to unblock');
      return;
    }
    try {
      const forever = bypassDuration === 'forever';
      const minutes = forever ? null : Number(bypassDuration);
      const target =
        bypassTarget.type === 'user'
          ? { userId: bypassTarget.id }
          : { deviceId: bypassTarget.id };
      const res = await createBypass(target, minutes, bypassReason);
      setMessage(
        forever
          ? `${bypassTarget.label} unlocked forever — it will stay unlocked until blocked again.`
          : `${bypassTarget.label} unlocked until ${new Date(res.endsAt).toLocaleTimeString()}`
      );
      setBypassModal(false);
      setBypassReason('');
      setBypassError('');
      await refreshNetwork();
    } catch (err: any) { setBypassError(err.message); }
  };

  const handleForceBlackout = async () => {
    const nextEnabled = !anyGroupForce;
    setForceBusy(true);
    try {
      await forceBlackout(nextEnabled);
      const res = await getNetworkStatus();
      setNetwork(res);
      setMessage(
        nextEnabled
          ? 'Force blackout ON — all groups blocked unless a credit pass is active.'
          : 'Group force blackout cleared.'
      );
    } catch (err: any) { setMessage(err.message); }
    finally { setForceBusy(false); }
  };

  const handleUserBlock = async (userId: string, name: string, enabled: boolean) => {
    try {
      await forceBlackout(enabled, { userId });
      await refreshNetwork();
      setMessage(enabled ? `Blocked all devices of ${name}.` : `Cleared force-block for ${name}.`);
    } catch (err: any) { setMessage(err.message); }
  };

  const handleDeviceBlock = async (deviceId: string, name: string, enabled: boolean) => {
    try {
      await forceBlackout(enabled, { deviceId });
      await refreshNetwork();
      setMessage(enabled ? `Blocked ${name}.` : `Cleared force-block for ${name}.`);
    } catch (err: any) { setMessage(err.message); }
  };

  const handleSyncAdguard = async () => {
    setSyncBusy(true);
    try {
      await syncAdguard();
      const res = await getNetworkStatus();
      setNetwork(res);
      setMessage(
        res.enforcement?.inSync === false
          ? 'Devices/rules pushed, but AdGuard rules still differ — another server may have overwritten them.'
          : 'Devices and rules pushed to AdGuard and verified.'
      );
    } catch (err: any) { setMessage(err.message); }
    finally { setSyncBusy(false); }
  };

  const deviceCount = network?.enforcement?.deviceCount ?? 0;
  const anyBlocked = network?.enforcement?.anyBlocked ?? false;
  const allBlocked =
    deviceCount > 0 && (network?.enforcement?.devices ?? []).every((d: any) => d.blocked);

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Parent Console</h1>

      {/* Enforcement Status — are we in blackout mode right now? */}
      <div className="card">
        <div className="flex justify-between items-center mb-2">
          <h2 className="text-lg font-bold">Enforcement Status</h2>
          <div className="flex gap-2">
            <button onClick={handleSyncAdguard} disabled={syncBusy} className="btn btn-secondary text-xs">Sync to AdGuard Now</button>
            <button onClick={refreshNetwork} className="btn btn-secondary text-xs">Refresh</button>
          </div>
        </div>
        {!network?.enforcement ? (
          <p className="text-sm text-gray-500">Loading…</p>
        ) : deviceCount === 0 ? (
          <p className="text-lg font-bold text-yellow-700">⚠️ No devices managed yet</p>
        ) : allBlocked ? (
          <p className="text-lg font-bold text-red-700">
            🔒 BLOCKED MODE — all {deviceCount} device{deviceCount === 1 ? '' : 's'} blocked
          </p>
        ) : anyBlocked ? (
          <p className="text-lg font-bold text-orange-700">
            ⚠️ PARTIALLY BLOCKED — some devices are blocked
          </p>
        ) : (
          <p className="text-lg font-bold text-green-700">
            🌐 UNLOCKED — internet open for at least one device
          </p>
        )}
        {(network?.enforcement?.users ?? []).map((u: any) => (
          <div key={u.id ?? '__unassigned__'} className="mt-3 border-t pt-2">
            <div className="flex flex-wrap justify-between items-center gap-2 mb-1">
              <div className="text-sm font-semibold">
                {u.name}
                {u.forceBlackout && (
                  <span className="ml-2 text-xs bg-red-100 text-red-800 px-2 py-0.5 rounded">
                    Force-block on
                  </span>
                )}
              </div>
              {u.id && (
                <div className="flex gap-1">
                  <button
                    onClick={() => handleUserBlock(u.id, u.name, true)}
                    className="btn btn-danger text-xs py-1"
                  >
                    Block all
                  </button>
                  <button
                    onClick={() => openBypass({ type: 'user', id: u.id, label: `All devices of ${u.name}` })}
                    className="btn btn-secondary text-xs py-1"
                  >
                    Unblock all
                  </button>
                </div>
              )}
            </div>
            <ul className="text-sm space-y-1">
              {u.devices.map((d: any) => {
                const chipClass = d.blocked
                  ? 'bg-red-100 text-red-800'
                  : d.state === 'bypass'
                    ? 'bg-yellow-100 text-yellow-800'
                    : 'bg-green-100 text-green-800';
                const chipLabel =
                  d.state === 'unconfigured'
                    ? 'No AdGuard client'
                    : d.blocked
                      ? d.kind?.startsWith('force')
                        ? 'Force blackout'
                        : 'Blocked'
                      : d.state === 'pass'
                        ? d.forceBlockOverridden
                          ? 'Unlocked (pass overrides block)'
                          : 'Unlocked (pass)'
                        : d.state === 'bypass'
                          ? 'Unlocked (bypass)'
                          : 'Unlocked';
                return (
                  <li key={d.deviceId} className="bg-gray-50 rounded-lg p-2">
                    <div className="flex flex-wrap justify-between gap-2">
                      <span className="font-medium">{d.name}</span>
                      <div className="flex items-center gap-1">
                        <span className={`text-xs px-2 py-0.5 rounded shrink-0 ${chipClass}`}>
                          {chipLabel}
                        </span>
                        {d.kind === 'force_device' ? (
                          <button
                            onClick={() => handleDeviceBlock(d.deviceId, d.name, false)}
                            className="btn btn-secondary text-xs py-0.5"
                          >
                            Clear block
                          </button>
                        ) : (
                          <button
                            onClick={() => handleDeviceBlock(d.deviceId, d.name, true)}
                            className="btn btn-danger text-xs py-0.5"
                          >
                            Block
                          </button>
                        )}
                        <button
                          onClick={() => openBypass({ type: 'device', id: d.deviceId, label: `Device ${d.name}` })}
                          className="btn btn-success text-xs py-0.5"
                        >
                          Unblock
                        </button>
                      </div>
                    </div>
                    <p className="text-xs text-gray-500 mt-1">
                      {d.detail}
                      {' · '}
                      <code>{d.clientName}</code>
                    </p>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
        <p className="text-xs mt-2">
          {network?.enforcement?.lastSyncAt ? (
            network.enforcement.lastSyncOk ? (
              <span className="text-green-600">Rules last pushed {new Date(network.enforcement.lastSyncAt).toLocaleString()} ✓</span>
            ) : (
              <span className="text-red-600">Rules NOT pushed — {network.enforcement.lastSyncError} (AdGuard may be stale)</span>
            )
          ) : (
            <span className="text-gray-500">No sync has run yet in this server process.</span>
          )}
          {' · '}
          {network?.enforcement?.inSync === true ? (
            <span className="text-green-600">AdGuard rules match desired state</span>
          ) : network?.enforcement?.inSync === false ? (
            <span className="text-red-600">AdGuard rules drifted from desired state — press Sync to AdGuard Now or check AdGuard</span>
          ) : (
            <span className="text-gray-500">Drift check unavailable</span>
          )}
        </p>
      </div>

      {/* Network Status */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Network Status</h2>
        <div className="grid grid-cols-2 gap-2 text-sm">
          <div>
            <span className={`font-medium ${network?.adguardOk ? 'text-green-600' : 'text-red-600'}`}>
              AdGuard: {network?.adguardOk ? 'Connected' : 'Unreachable'}
            </span>
          </div>
          <div>
            <span className={`font-medium ${network?.opnsenseOk ? 'text-green-600' : 'text-red-600'}`}>
              OPNsense: {network?.opnsenseOk ? 'Connected' : 'Unreachable'}
            </span>
          </div>
        </div>
        {network?.activeRedemptions?.length > 0 && (
          <p className="text-xs text-gray-500 mt-1">
            Active passes: {network.activeRedemptions.map((r: any) => `${r.user_name ?? ''} ${r.package_name} until ${new Date(r.ends_at).toLocaleTimeString()}`).join(', ')}
          </p>
        )}
        {network?.activeBypasses?.length > 0 && (
          <p className="text-xs text-yellow-600 mt-1">
            Emergency bypass: {network.activeBypasses.map((b: any) => {
              const target = b.target_user_name
                ? `all devices of ${b.target_user_name}`
                : b.target_device_name
                  ? `device ${b.target_device_name}`
                  : b.target_group_name
                    ? `group ${b.target_group_name}`
                    : 'group';
              return `${target} — ${b.reason} ${b.ends_at ? `until ${new Date(b.ends_at).toLocaleTimeString()}` : 'forever'}`;
            }).join('; ')}
          </p>
        )}
      </div>

      {/* Approval Queue */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Pending Approvals</h2>
        {submissions.length === 0 ? (
          <p className="text-sm text-gray-500">No pending submissions.</p>
        ) : (
          <div className="space-y-2">
            {submissions.map((sub) => (
              <WorkLineItem
                key={sub.id}
                item={sub}
                showUser
                actions={
                  <>
                    <button onClick={() => handleApprove(sub)} className="btn btn-success text-xs py-1">
                      Approve
                    </button>
                    <button onClick={() => openAdjust(sub)} className="btn btn-secondary text-xs py-1">
                      Adjust credits &amp; approve
                    </button>
                    <button onClick={() => openReject(sub)} className="btn btn-danger text-xs py-1">
                      Reject
                    </button>
                  </>
                }
              />
            ))}
          </div>
        )}
      </div>

      {/* Quick Actions */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Quick Actions</h2>
        <div className="flex gap-2 flex-wrap">
          <button
            onClick={handleForceBlackout}
            disabled={forceBusy}
            className={`btn ${anyGroupForce ? 'btn-secondary' : 'btn-danger'}`}
          >
            {anyGroupForce ? 'Clear Group Blackout' : 'Force Blackout Now'}
          </button>
          <button onClick={() => openBypass()} className="btn btn-secondary">Emergency Unblock</button>
          <Link to="/admin/rules" className="btn btn-secondary">Manage Rules</Link>
          <Link to="/admin/whitelist" className="btn btn-secondary">Whitelist</Link>
          <Link to="/admin/devices" className="btn btn-secondary">Devices</Link>
          <Link to="/admin/automation" className="btn btn-secondary">Automation Logs</Link>
          <Link to="/admin/settings" className="btn btn-secondary">Settings</Link>
          <Link to="/admin/users" className="btn btn-secondary">Users &amp; Links</Link>
        </div>
      </div>

      {message && <div className="card"><p className="text-sm font-medium">{message}</p></div>}

      {/* Parent review sheet (adjust / reject) */}
      {reviewModal && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !reviewBusy) setReviewModal(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="review-sheet-title"
            className="w-full sm:max-w-md bg-white rounded-t-2xl sm:rounded-2xl shadow-xl max-h-[92vh] overflow-y-auto p-4 pb-[calc(1rem+env(safe-area-inset-bottom))]"
          >
            <h2 id="review-sheet-title" className="text-lg font-bold mb-1">
              {reviewModal.type === 'adjust' ? 'Adjust credits & approve' : 'Reject item'}
            </h2>
            <p className="text-xs text-gray-500 mb-3">
              {reviewModal.item.workTypeName} — {reviewModal.item.quantity} {reviewModal.item.unitLabel}
              {reviewModal.item.userName ? ` for ${reviewModal.item.userName}` : ''} · calculated{' '}
              {reviewModal.item.creditsCalculated} credits
            </p>
            {reviewModal.type === 'adjust' && (
              <div className="mb-3">
                <label htmlFor="review-awarded" className="block text-sm font-medium mb-1">
                  Awarded credits
                </label>
                <input
                  id="review-awarded"
                  type="number"
                  inputMode="numeric"
                  min="0"
                  step="1"
                  value={awardedInput}
                  onChange={(e) => setAwardedInput(e.target.value)}
                  className="w-full border rounded-lg px-3 py-2"
                />
                <p className="text-xs text-gray-500 mt-1">
                  If this differs from {reviewModal.item.creditsCalculated}, the item is marked Adjusted. A parent note is required.
                </p>
              </div>
            )}
            <label htmlFor="review-note" className="block text-sm font-medium mb-1">
              Parent note {reviewModal.type === 'reject' ? '(required)' : '(required if adjusting)'}
            </label>
            <textarea
              id="review-note"
              value={reviewNote}
              onChange={(e) => setReviewNote(e.target.value)}
              rows={3}
              className="w-full border rounded-lg px-3 py-2"
              placeholder={
                reviewModal.type === 'reject'
                  ? 'Explain why this item is rejected'
                  : 'Explain the credit adjustment'
              }
            />
            {reviewError && (
              <p role="alert" className="text-sm text-red-600 mt-2">
                {reviewError}
              </p>
            )}
            <div className="flex flex-col-reverse sm:flex-row gap-2 mt-3">
              <button
                type="button"
                onClick={() => setReviewModal(null)}
                disabled={reviewBusy}
                className="btn btn-secondary w-full sm:w-auto"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={submitReview}
                disabled={reviewBusy}
                className={`btn w-full sm:flex-1 ${reviewModal.type === 'reject' ? 'btn-danger' : 'btn-primary'}`}
              >
                {reviewBusy ? 'Saving…' : reviewModal.type === 'reject' ? 'Reject item' : 'Save & approve'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bypass Modal */}
      {bypassModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="bypass-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
        >
          <div className="card border-yellow-400 bg-yellow-50 w-full max-w-md max-h-[90vh] overflow-y-auto">
            <h3 id="bypass-modal-title" className="font-bold mb-2">Emergency Unblock</h3>
            <div className="space-y-2">
              {anyGroupForce && (
                <p className="text-xs text-red-700 bg-red-100 rounded-lg px-2 py-1">
                  A group force blackout is active — clear it from Quick Actions before a user/device bypass can unlock.
                </p>
              )}
              <select
                value={bypassTarget ? `${bypassTarget.type}:${bypassTarget.id}` : ''}
                onChange={(e) => {
                  const found = targets.find((t) => `${t.type}:${t.id}` === e.target.value);
                  if (found) setBypassTarget(found);
                }}
                className="w-full border rounded-lg px-3 py-2 text-sm"
              >
                {targets.length === 0 && <option value="">No users or devices</option>}
                <optgroup label="All devices of a user">
                  {targets.filter((t) => t.type === 'user').map((t) => (
                    <option key={`user:${t.id}`} value={`user:${t.id}`}>{t.label}</option>
                  ))}
                </optgroup>
                <optgroup label="One device">
                  {targets.filter((t) => t.type === 'device').map((t) => (
                    <option key={`device:${t.id}`} value={`device:${t.id}`}>{t.label}</option>
                  ))}
                </optgroup>
              </select>
              <select value={bypassDuration} onChange={e => setBypassDuration(e.target.value)} className="w-full border rounded-lg px-3 py-2">
                <option value={15}>15 minutes</option>
                <option value={30}>30 minutes</option>
                <option value={60}>1 hour</option>
                <option value={180}>3 hours</option>
                <option value={360}>6 hours</option>
                <option value={720}>12 hours</option>
                <option value="forever">Forever (do not block again)</option>
              </select>
              <input
                type="text"
                value={bypassReason}
                onChange={e => setBypassReason(e.target.value)}
                placeholder="Reason (optional, e.g. online class)"
                className="w-full border rounded-lg px-3 py-2"
                autoFocus
              />
              {bypassError && <p role="alert" className="text-sm text-red-600 font-medium">{bypassError}</p>}
              <p className="text-xs text-gray-500">
                Individually force-blocked devices stay blocked until their own block is cleared.
              </p>
              <div className="flex gap-2">
                <button onClick={handleBypass} disabled={!bypassTarget} className="btn btn-primary flex-1">Activate</button>
                <button onClick={() => { setBypassError(''); setBypassModal(false); }} className="btn btn-secondary flex-1">Cancel</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
