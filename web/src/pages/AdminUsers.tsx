import React, { useEffect, useState } from 'react';
import { getUsers, saveUserLink, deleteUserLink } from '../api';

interface UserLink {
  id: string;
  provider: string;
  label: string | null;
  url: string;
  updatedAt: string;
}

interface AdminUser {
  id: string;
  externalId?: string;
  username: string | null;
  email?: string | null;
  displayName: string;
  role: string;
  createdAt: string;
  lastLoginAt: string | null;
  links: UserLink[];
}

interface FormState {
  provider: string;
  label: string;
  url: string;
}

const EMPTY_FORM: FormState = { provider: 'keybr', label: '', url: '' };

export default function AdminUsers() {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [forms, setForms] = useState<Record<string, FormState>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState('');

  const load = async () => {
    try {
      const res = await getUsers();
      setUsers(res.users);
    } catch (err: any) {
      setMessage(err.message);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const getForm = (userId: string): FormState => forms[userId] ?? EMPTY_FORM;
  const setForm = (userId: string, patch: Partial<FormState>) =>
    setForms(prev => ({ ...prev, [userId]: { ...getForm(userId), ...patch } }));

  const handleSave = async (u: AdminUser) => {
    const f = getForm(u.id);
    setBusy(u.id);
    setMessage('');
    try {
      await saveUserLink(u.id, {
        provider: f.provider.trim(),
        label: f.label.trim() || undefined,
        url: f.url.trim(),
      });
      setMessage(`Saved ${f.provider.trim()} link for ${u.displayName}`);
      setForms(prev => ({ ...prev, [u.id]: { ...EMPTY_FORM } }));
      await load();
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusy(null);
    }
  };

  const handleRemove = async (u: AdminUser, link: UserLink) => {
    setBusy(u.id);
    setMessage('');
    try {
      await deleteUserLink(u.id, link.provider);
      setMessage(`Removed ${link.provider} link for ${u.displayName}`);
      await load();
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusy(null);
    }
  };

  const startEdit = (u: AdminUser, link: UserLink) =>
    setForm(u.id, { provider: link.provider, label: link.label ?? '', url: link.url });

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Users &amp; Linked Accounts</h1>
      <p className="text-sm text-gray-500">
        External accounts tied to a specific user. The Keybr auto-checker reads the{' '}
        <code className="bg-gray-100 px-1 rounded">keybr</code> link of the user it runs for.
      </p>

      <datalist id="link-providers">
        <option value="keybr" />
        <option value="khan_academy" />
      </datalist>

      {message && (
        <div className="card">
          <p className="text-sm font-medium">{message}</p>
        </div>
      )}

      {users.map((u) => {
        const form = getForm(u.id);
        const isBusy = busy === u.id;
        return (
          <div key={u.id} className="card">
            <div className="flex justify-between items-start mb-2">
              <div>
                <p className="font-bold">
                  {u.displayName}{' '}
                  {u.username && (
                    <span className="text-sm text-gray-500 font-normal">@{u.username}</span>
                  )}
                </p>
                {u.email && <p className="text-xs text-gray-500">{u.email}</p>}
                <p className="text-xs text-gray-500">
                  {u.lastLoginAt
                    ? `Last login: ${new Date(u.lastLoginAt).toLocaleString()}`
                    : 'Never logged in'}
                </p>
              </div>
              <span
                className={`text-xs px-2 py-1 rounded ${
                  u.role === 'admin' ? 'bg-purple-100 text-purple-800' : 'bg-blue-100 text-blue-800'
                }`}
              >
                {u.role}
              </span>
            </div>

            {/* Existing links */}
            <div className="space-y-2 mb-3">
              {u.links.length === 0 && (
                <p className="text-sm text-gray-500">No linked accounts yet.</p>
              )}
              {u.links.map((link) => (
                <div
                  key={link.id}
                  className="bg-gray-50 rounded-lg p-2 flex justify-between items-start gap-2"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      <span className="text-xs bg-gray-200 text-gray-700 px-2 py-0.5 rounded mr-2">
                        {link.provider}
                      </span>
                      {link.label || link.provider}
                    </p>
                    <a
                      href={link.url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-xs text-blue-600 underline break-all"
                    >
                      {link.url}
                    </a>
                    <p className="text-xs text-gray-400">
                      Updated {new Date(link.updatedAt).toLocaleString()}
                    </p>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <button
                      onClick={() => startEdit(u, link)}
                      disabled={isBusy}
                      className="btn btn-secondary text-xs"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => handleRemove(u, link)}
                      disabled={isBusy}
                      className="btn btn-danger text-xs"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {/* Add / update a link */}
            <div className="border-t pt-3">
              <p className="text-xs font-medium text-gray-600 mb-2">Add or update a link</p>
              <div className="space-y-2">
                <div className="flex gap-2">
                  <input
                    type="text"
                    list="link-providers"
                    value={form.provider}
                    onChange={e => setForm(u.id, { provider: e.target.value })}
                    placeholder="provider (e.g. keybr)"
                    className="w-1/3 border rounded-lg px-3 py-2 text-sm"
                  />
                  <input
                    type="text"
                    value={form.label}
                    onChange={e => setForm(u.id, { label: e.target.value })}
                    placeholder="Label (optional, e.g. Keybr profile)"
                    className="flex-1 border rounded-lg px-3 py-2 text-sm"
                  />
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={form.url}
                    onChange={e => setForm(u.id, { url: e.target.value })}
                    placeholder="https://www.keybr.com/profile/..."
                    className="flex-1 border rounded-lg px-3 py-2 text-sm"
                  />
                  <button
                    onClick={() => handleSave(u)}
                    disabled={isBusy || !form.provider.trim() || !form.url.trim()}
                    className="btn btn-primary"
                  >
                    {isBusy ? 'Saving...' : 'Save'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
