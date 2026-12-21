import React, { useEffect, useState } from 'react';
import { getUsers, saveUserAccount, updateUserAccount, deleteUserAccount } from '../api';

interface UserAccount {
  id: string;
  provider: string;
  label: string | null;
  identifier: string;
  hasSecret: boolean;
  isActive: boolean;
  createdAt: string;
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
  accounts: UserAccount[];
}

interface AccountForm {
  provider: string;
  label: string;
  identifier: string;
  secret: string;
  isActive: boolean;
}

const EMPTY_FORM: AccountForm = {
  provider: 'keybr',
  label: '',
  identifier: '',
  secret: '',
  isActive: true,
};

export default function AdminUsers() {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [forms, setForms] = useState<Record<string, AccountForm>>({});
  const [editing, setEditing] = useState<Record<string, string | null>>({});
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

  const getForm = (userId: string): AccountForm => forms[userId] ?? EMPTY_FORM;
  const setForm = (userId: string, patch: Partial<AccountForm>) =>
    setForms(prev => ({ ...prev, [userId]: { ...getForm(userId), ...patch } }));
  const getEditingId = (userId: string): string | null => editing[userId] ?? null;

  const resetForm = (userId: string) => {
    setForms(prev => ({ ...prev, [userId]: { ...EMPTY_FORM } }));
    setEditing(prev => ({ ...prev, [userId]: null }));
  };

  const handleSave = async (u: AdminUser) => {
    const f = getForm(u.id);
    const accountId = getEditingId(u.id);
    setBusy(u.id);
    setMessage('');
    try {
      if (accountId) {
        await updateUserAccount(u.id, accountId, {
          provider: f.provider.trim(),
          label: f.label.trim(),
          identifier: f.identifier.trim(),
          isActive: f.isActive,
          ...(f.secret.trim() ? { secret: f.secret.trim() } : {}),
        });
        setMessage(`Updated ${f.provider.trim()} account for ${u.displayName}`);
      } else {
        await saveUserAccount(u.id, {
          provider: f.provider.trim(),
          label: f.label.trim() || undefined,
          identifier: f.identifier.trim(),
          ...(f.secret.trim() ? { secret: f.secret.trim() } : {}),
        });
        setMessage(`Added ${f.provider.trim()} account for ${u.displayName}`);
      }
      resetForm(u.id);
      await load();
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusy(null);
    }
  };

  const handleRemove = async (u: AdminUser, account: UserAccount) => {
    setBusy(u.id);
    setMessage('');
    try {
      await deleteUserAccount(u.id, account.id);
      setMessage(`Removed ${account.provider} account for ${u.displayName}`);
      if (getEditingId(u.id) === account.id) resetForm(u.id);
      await load();
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusy(null);
    }
  };

  const startEdit = (u: AdminUser, account: UserAccount) => {
    setEditing(prev => ({ ...prev, [u.id]: account.id }));
    setForms(prev => ({
      ...prev,
      [u.id]: {
        provider: account.provider,
        label: account.label ?? '',
        identifier: account.identifier,
        secret: '',
        isActive: account.isActive,
      },
    }));
  };

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Users &amp; Linked Accounts</h1>
      <p className="text-sm text-gray-500">
        External accounts tied to a specific user. A user can have multiple accounts per
        provider (for example two Keybr profiles or two Khan Academy accounts). Automated
        checking loops through every active account and reports each result separately.
        Khan Academy accounts need their own saved session cookies; each account's
        cookies are kept separate and encrypted at rest.
      </p>

      <datalist id="account-providers">
        <option value="keybr" />
        <option value="khan_academy" />
        <option value="lichess" />
      </datalist>

      {message && (
        <div className="card">
          <p className="text-sm font-medium">{message}</p>
        </div>
      )}

      {users.map((u) => {
        const form = getForm(u.id);
        const editingId = getEditingId(u.id);
        const isBusy = busy === u.id;
        const provider = form.provider.trim().toLowerCase();
        const showSecretField = provider === 'khan_academy';
        const accounts = u.accounts ?? [];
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

            {/* Existing linked accounts */}
            <div className="space-y-2 mb-3">
              {accounts.length === 0 && (
                <p className="text-sm text-gray-500">No linked accounts yet.</p>
              )}
              {accounts.map((account) => (
                <div
                  key={account.id}
                  className="bg-gray-50 rounded-lg p-2 flex justify-between items-start gap-2"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      <span className="text-xs bg-gray-200 text-gray-700 px-2 py-0.5 rounded mr-2">
                        {account.provider}
                      </span>
                      {account.label || account.provider}
                      {!account.isActive && (
                        <span className="ml-2 text-xs bg-yellow-100 text-yellow-800 px-2 py-0.5 rounded">
                          inactive
                        </span>
                      )}
                      {account.hasSecret && (
                        <span className="ml-2 text-xs bg-green-100 text-green-800 px-2 py-0.5 rounded">
                          session saved
                        </span>
                      )}
                    </p>
                    {/^https?:\/\//i.test(account.identifier) ? (
                      <a
                        href={account.identifier}
                        target="_blank"
                        rel="noreferrer"
                        className="text-xs text-blue-600 underline break-all"
                      >
                        {account.identifier}
                      </a>
                    ) : (
                      <p className="text-xs text-gray-700 break-all">{account.identifier}</p>
                    )}
                    {account.provider === 'khan_academy' && !account.hasSecret && (
                      <p className="text-xs text-orange-600">No Khan session saved yet.</p>
                    )}
                    <p className="text-xs text-gray-400">
                      Updated {new Date(account.updatedAt).toLocaleString()}
                    </p>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <button
                      onClick={() => startEdit(u, account)}
                      disabled={isBusy}
                      className="btn btn-secondary text-xs"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => handleRemove(u, account)}
                      disabled={isBusy}
                      className="btn btn-danger text-xs"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {/* Add / edit an account */}
            <div className="border-t pt-3">
              <p className="text-xs font-medium text-gray-600 mb-2">
                {editingId ? 'Edit account' : 'Add an account'}
              </p>
              <div className="space-y-2">
                <div className="flex gap-2">
                  <input
                    type="text"
                    list="account-providers"
                    value={form.provider}
                    onChange={e => setForm(u.id, { provider: e.target.value })}
                    placeholder="provider (e.g. keybr)"
                    className="w-1/3 border rounded-lg px-3 py-2 text-sm"
                  />
                  <input
                    type="text"
                    value={form.label}
                    onChange={e => setForm(u.id, { label: e.target.value })}
                    placeholder="Label (optional, e.g. School Khan)"
                    className="flex-1 border rounded-lg px-3 py-2 text-sm"
                  />
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={form.identifier}
                    onChange={e => setForm(u.id, { identifier: e.target.value })}
                    placeholder="Profile URL (Keybr/Khan) or username (Lichess/Khan)"
                    className="flex-1 border rounded-lg px-3 py-2 text-sm"
                  />
                  {editingId && (
                    <label className="flex items-center gap-1 text-xs text-gray-600 shrink-0">
                      <input
                        type="checkbox"
                        checked={form.isActive}
                        onChange={e => setForm(u.id, { isActive: e.target.checked })}
                      />
                      Active
                    </label>
                  )}
                </div>
                {showSecretField && (
                  <textarea
                    value={form.secret}
                    onChange={e => setForm(u.id, { secret: e.target.value })}
                    placeholder={
                      editingId
                        ? 'Khan session cookies JSON (leave blank to keep the saved session)'
                        : 'Khan session cookies JSON (array of cookies or { "cookies": [...] })'
                    }
                    rows={3}
                    className="w-full border rounded-lg px-3 py-2 text-xs font-mono"
                  />
                )}
                <div className="flex gap-2">
                  <button
                    onClick={() => handleSave(u)}
                    disabled={isBusy || !form.provider.trim() || !form.identifier.trim()}
                    className="btn btn-primary"
                  >
                    {isBusy ? 'Saving...' : editingId ? 'Save changes' : 'Add account'}
                  </button>
                  {editingId && (
                    <button
                      onClick={() => resetForm(u.id)}
                      disabled={isBusy}
                      className="btn btn-secondary"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
