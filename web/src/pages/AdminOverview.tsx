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
      <div className="flex justify-between items-center">
        <h1 className="text-2xl font-bold">Parent Console</h1>
        <Link to="/admin/calendar" className="btn btn-secondary">Calendar</Link>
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
