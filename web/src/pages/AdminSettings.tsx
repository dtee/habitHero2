import React, { useEffect, useState } from 'react';
import { getSettings, saveSetting, testConnections } from '../api';

export default function AdminSettings() {
  const [settings, setSettings] = useState<any>(null);
  const [testResult, setTestResult] = useState('');
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');

  useEffect(() => {
    getSettings().then(setSettings).catch(console.error);
  }, []);

  const handleSave = async (key: string, value: string, isSecret: boolean) => {
    try {
      await saveSetting(key, value, isSecret);
      setMessage(`Saved ${key}`);
      setEditing(prev => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      getSettings().then(setSettings);
    } catch (err: any) { setMessage(err.message); }
  };

  const handleTest = async () => {
    setTestResult('Testing...');
    try {
      const keyMap: Record<string, string> = {
        'adguard.url': 'adguardUrl',
        'adguard.username': 'adguardUsername',
        'adguard.password': 'adguardPassword',
        'opnsense.url': 'opnsenseUrl',
        'opnsense.username': 'opnsenseUsername',
        'opnsense.password': 'opnsensePassword',
      };
      const overrides: Record<string, string> = {};
      for (const [field, value] of Object.entries(editing)) {
        if (keyMap[field]) overrides[keyMap[field]] = value;
      }
      const res = await testConnections(overrides);
      const unsavedNote = Object.keys(overrides).length > 0
        ? ' (tested unsaved values — click Save on each field to keep them)'
        : '';
      setTestResult(`AdGuard: ${res.adguardOk ? 'OK' : 'FAIL'} · OPNsense: ${res.opnsenseOk ? 'OK' : 'FAIL'}${unsavedNote}`);
    } catch (err: any) { setTestResult(`Error: ${err.message}`); }
  };

  if (!settings) return <div className="p-4">Loading...</div>;

  const fields = [
    { key: 'adguard.url', label: 'AdGuard Home URL', secret: false, value: settings.adguardUrl },
    { key: 'adguard.username', label: 'AdGuard Username', secret: true, set: settings.adguardUsernameSet },
    { key: 'adguard.password', label: 'AdGuard Password', secret: true, set: settings.adguardPasswordSet },
    { key: 'opnsense.url', label: 'OPNsense URL', secret: false, value: settings.opnsenseUrl },
    { key: 'opnsense.username', label: 'OPNsense API Key', secret: true, set: settings.opnsenseUsernameSet },
    { key: 'opnsense.password', label: 'OPNsense API Secret', secret: true, set: settings.opnsensePasswordSet },
    { key: 'timezone', label: 'Household Timezone', secret: false, value: settings.timezone },
    { key: 'browserless.url', label: 'Browserless WSS URL', secret: false, value: settings.browserlessUrl },
    { key: 'enforcement.cadence_minutes', label: 'Enforcement Sync Cadence (minutes)', secret: false, value: settings.enforcementCadenceMinutes ?? 5 },
  ];

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Settings</h1>
      <p className="text-sm text-gray-500">Integration credentials and configuration. Secrets are encrypted at rest.</p>

      <div className="card">
        <h2 className="text-lg font-bold mb-2">Connectivity</h2>
        <button onClick={handleTest} className="btn btn-primary">Test Connections</button>
        {testResult && <p className="mt-2 text-sm font-medium">{testResult}</p>}
      </div>

      <div className="card">
        <h2 className="text-lg font-bold mb-2">Configuration</h2>
        <div className="space-y-3">
          {fields.map((f) => (
            <div key={f.key}>
              <label className="block text-sm font-medium text-gray-700 mb-1">{f.label}</label>
              <div className="flex gap-2">
                <input
                  type={f.secret ? 'password' : 'text'}
                  value={editing[f.key] ?? (f.secret ? '' : (f.value ?? ''))}
                  onChange={e => setEditing(prev => ({ ...prev, [f.key]: e.target.value }))}
                  placeholder={f.secret ? (f.set ? 'Set — type to replace' : 'Enter value') : 'Enter value'}
                  className="flex-1 border rounded-lg px-3 py-2"
                />
                <button
                  onClick={() => handleSave(f.key, editing[f.key] ?? '', f.secret)}
                  disabled={!editing[f.key]}
                  className="btn btn-secondary"
                >
                  Save
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      {message && <div className="card"><p className="text-sm font-medium">{message}</p></div>}
    </div>
  );
}
