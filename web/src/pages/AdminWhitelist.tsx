import React, { useEffect, useState } from 'react';
import { getWhitelist, addWhitelist, removeWhitelist } from '../api';

export default function AdminWhitelist() {
  const [domains, setDomains] = useState<any[]>([]);
  const [newDomain, setNewDomain] = useState('');
  const [newCategory, setNewCategory] = useState('Education');
  const [message, setMessage] = useState('');

  useEffect(() => {
    getWhitelist().then(res => setDomains(res.whitelist)).catch(console.error);
  }, []);

  const handleAdd = async () => {
    try {
      const res = await fetch('/api/admin/devices').then(r => r.json());
      const groupId = res.devices?.[0]?.group_id;
      if (!groupId) { setMessage('No device group'); return; }
      await addWhitelist(groupId, newDomain, newCategory);
      setMessage(`Added ${newDomain}`);
      setNewDomain('');
      getWhitelist().then(r => setDomains(r.whitelist));
    } catch (err: any) { setMessage(err.message); }
  };

  const handleRemove = async (id: string) => {
    try {
      await removeWhitelist(id);
      setMessage('Removed');
      getWhitelist().then(r => setDomains(r.whitelist));
    } catch (err: any) { setMessage(err.message); }
  };

  const categories = ['Education', 'Chess', 'Utility'];

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Whitelist Manager</h1>
      <p className="text-sm text-gray-500">Domains accessible during blackout mode.</p>

      <div className="card">
        <h2 className="text-lg font-bold mb-2">Current Whitelist</h2>
        <div className="space-y-2">
          {domains.map((d) => (
            <div key={d.id} className="bg-gray-50 rounded-lg p-2 flex justify-between items-center">
              <div>
                <p className="text-sm font-medium">{d.domain}</p>
                <p className="text-xs text-gray-500">{d.category}{d.is_enabled ? '' : ' (disabled)'}</p>
              </div>
              <button onClick={() => handleRemove(d.id)} className="btn btn-danger text-xs">Remove</button>
            </div>
          ))}
        </div>
      </div>

      <div className="card">
        <h2 className="text-lg font-bold mb-2">Add Domain</h2>
        <div className="flex gap-2">
          <input
            type="text"
            value={newDomain}
            onChange={e => setNewDomain(e.target.value)}
            placeholder="example.com"
            className="flex-1 border rounded-lg px-3 py-2"
          />
          <select value={newCategory} onChange={e => setNewCategory(e.target.value)} className="border rounded-lg px-3 py-2">
            {categories.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <button onClick={handleAdd} disabled={!newDomain} className="btn btn-primary">Add</button>
        </div>
      </div>

      {message && <div className="card"><p className="text-sm font-medium">{message}</p></div>}
    </div>
  );
}
