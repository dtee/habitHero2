import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getSubmissions, approveSubmission, rejectSubmission, getNetworkStatus, createBypass } from '../api';

export default function AdminOverview() {
  const [submissions, setSubmissions] = useState<any[]>([]);
  const [network, setNetwork] = useState<any>(null);
  const [bypassModal, setBypassModal] = useState(false);
  const [bypassMinutes, setBypassMinutes] = useState(30);
  const [bypassReason, setBypassReason] = useState('');
  const [message, setMessage] = useState('');

  const refreshNetwork = async () => {
    try {
      const res = await getNetworkStatus();
      setNetwork(res);
    } catch (err: any) { setMessage(`Error: ${err.message}`); }
  };

  useEffect(() => {
    getSubmissions().then(res => setSubmissions(res.submissions)).catch(console.error);
    getNetworkStatus().then(setNetwork).catch(console.error);
  }, []);

  const handleApprove = async (id: string) => {
    try {
      await approveSubmission(id);
      setMessage('Approved!');
      setSubmissions(prev => prev.filter(s => s.id !== id));
    } catch (err: any) { setMessage(err.message); }
  };

  const handleReject = async (id: string) => {
    try {
      await rejectSubmission(id, 'Rejected by admin');
      setMessage('Rejected.');
      setSubmissions(prev => prev.filter(s => s.id !== id));
    } catch (err: any) { setMessage(err.message); }
  };

  const handleBypass = async () => {
    try {
      const groups = await fetch('/api/admin/devices').then(r => r.json());
      const groupId = groups.devices?.[0]?.group_id;
      if (!groupId) { setMessage('No device group found'); return; }
      const res = await createBypass(groupId, bypassMinutes, bypassReason);
      setMessage(`Emergency bypass active until ${new Date(res.endsAt).toLocaleTimeString()}`);
      setBypassModal(false);
      setBypassReason('');
      getNetworkStatus().then(setNetwork);
    } catch (err: any) { setMessage(err.message); }
  };

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Parent Console</h1>

      {/* Enforcement Status — are we in blackout mode right now? */}
      <div className="card">
        <div className="flex justify-between items-center mb-2">
          <h2 className="text-lg font-bold">Enforcement Status</h2>
          <button onClick={refreshNetwork} className="btn btn-secondary text-xs">Refresh</button>
        </div>
        {!network?.enforcement ? (
          <p className="text-sm text-gray-500">Loading…</p>
        ) : network.enforcement.anyBlocked ? (
          <p className="text-lg font-bold text-red-700">
            🔒 BLOCKED MODE —{' '}
            {network.enforcement.groupCount === 0
              ? 'no device groups configured'
              : network.enforcement.groups.map((g: any) => g.name).join(', ')}{' '}
            {network.enforcement.anyBlocked ? '' : ''}
          </p>
        ) : network.enforcement.groupCount === 0 ? (
          <p className="text-lg font-bold text-yellow-700">⚠️ No device groups configured</p>
        ) : (
          <p className="text-lg font-bold text-green-700">🌐 UNLOCKED — internet open for at least one group</p>
        )}
        {network?.enforcement?.groups?.length > 0 && (
          <ul className="text-sm mt-2 space-y-1">
            {network.enforcement.groups.map((g: any) => (
              <li key={g.id} className="flex justify-between gap-2">
                <span className="font-medium">{g.name}</span>
                <span className={`text-xs px-2 py-0.5 rounded shrink-0 ${
                  g.state === 'pass' ? 'bg-green-100 text-green-800'
                  : g.state === 'bypass' ? 'bg-yellow-100 text-yellow-800'
                  : g.state === 'force' ? 'bg-red-100 text-red-800'
                  : 'bg-red-100 text-red-800'
                }`}>
                  {g.state === 'pass' ? 'Unlocked (pass)'
                    : g.state === 'bypass' ? 'Unlocked (bypass)'
                    : g.state === 'force' ? 'Force blackout'
                    : 'Blocked'}
                </span>
                <span className="text-xs text-gray-500 text-right max-w-[50%]">{g.detail}</span>
              </li>
            ))}
          </ul>
        )}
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
            <span className="text-red-600">AdGuard rules drifted from desired state — run Sync or check AdGuard</span>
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
            Active passes: {network.activeRedemptions.map((r: any) => `${r.package_name} until ${new Date(r.ends_at).toLocaleTimeString()}`).join(', ')}
          </p>
        )}
        {network?.activeBypasses?.length > 0 && (
          <p className="text-xs text-yellow-600 mt-1">
            Emergency bypass: {network.activeBypasses.map((b: any) => `${b.reason} until ${new Date(b.ends_at).toLocaleTimeString()}`).join(', ')}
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
              <div key={sub.id} className="bg-gray-50 rounded-lg p-3">
                <div className="flex justify-between items-start">
                  <div>
                    <p className="font-medium">{sub.work_type_name}</p>
                    <p className="text-xs text-gray-500">
                      {sub.units_claimed} units · {sub.credits_calculated} credits · {sub.source} · {new Date(sub.submitted_at).toLocaleString()}
                    </p>
                    {sub.notes && <p className="text-xs text-gray-600 mt-1">"{sub.notes}"</p>}
                  </div>
                  <div className="flex gap-1">
                    <button onClick={() => handleApprove(sub.id)} className="btn btn-success text-xs">Approve</button>
                    <button onClick={() => handleReject(sub.id)} className="btn btn-danger text-xs">Reject</button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Quick Actions */}
      <div className="card">
        <h2 className="text-lg font-bold mb-2">Quick Actions</h2>
        <div className="flex gap-2 flex-wrap">
          <button onClick={() => setBypassModal(true)} className="btn btn-secondary">Emergency Unblock</button>
          <Link to="/admin/rules" className="btn btn-secondary">Manage Rules</Link>
          <Link to="/admin/whitelist" className="btn btn-secondary">Whitelist</Link>
          <Link to="/admin/devices" className="btn btn-secondary">Devices</Link>
          <Link to="/admin/automation" className="btn btn-secondary">Automation Logs</Link>
          <Link to="/admin/settings" className="btn btn-secondary">Settings</Link>
          <Link to="/admin/users" className="btn btn-secondary">Users &amp; Links</Link>
        </div>
      </div>

      {message && <div className="card"><p className="text-sm font-medium">{message}</p></div>}

      {/* Bypass Modal */}
      {bypassModal && (
        <div className="card border-yellow-400 bg-yellow-50">
          <h3 className="font-bold mb-2">Emergency Unblock</h3>
          <div className="space-y-2">
            <select value={bypassMinutes} onChange={e => setBypassMinutes(Number(e.target.value))} className="w-full border rounded-lg px-3 py-2">
              <option value={15}>15 minutes</option>
              <option value={30}>30 minutes</option>
              <option value={60}>1 hour</option>
            </select>
            <input
              type="text"
              value={bypassReason}
              onChange={e => setBypassReason(e.target.value)}
              placeholder="Reason (required, e.g. online class)"
              className="w-full border rounded-lg px-3 py-2"
              required
            />
            <div className="flex gap-2">
              <button onClick={handleBypass} disabled={!bypassReason} className="btn btn-primary flex-1">Activate</button>
              <button onClick={() => setBypassModal(false)} className="btn btn-secondary flex-1">Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
