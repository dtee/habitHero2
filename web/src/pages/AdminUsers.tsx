import React, { useEffect, useState } from 'react';
import { getUsers, getProviders, type ProviderInfo } from '../api';
import AccountManager, { type AccountRecord } from '../components/AccountManager';

interface AdminUser {
  id: string;
  externalId?: string;
  username: string | null;
  email?: string | null;
  displayName: string;
  role: string;
  createdAt: string;
  lastLoginAt: string | null;
  accounts: AccountRecord[];
}

export default function AdminUsers() {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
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
    getProviders()
      .then((res) => setProviders(res.providers))
      .catch((err: any) => setMessage(err.message));
  }, []);

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-bold">Users &amp; Linked Accounts</h1>
      <p className="text-sm text-gray-500">
        External accounts tied to a specific user. A user can have multiple accounts per
        provider (for example two Keybr profiles or two Khan Academy accounts). You can add
        accounts for any user (including yourself), update the profile link or saved session
        cookie, and run Sync per account to award today&apos;s credits. Users can do the same
        for their own accounts on the Linked Accounts page.
      </p>

      {message && (
        <div className="card">
          <p className="text-sm font-medium">{message}</p>
        </div>
      )}

      {users.map((u) => (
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
          <AccountManager
            scope={{ kind: 'admin', userId: u.id }}
            accounts={u.accounts ?? []}
            providers={providers}
            onChanged={load}
          />
        </div>
      ))}
    </div>
  );
}
