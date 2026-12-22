import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getMe, getMyAccounts, getProviders, type ProviderInfo } from '../api';
import AccountManager, { type AccountRecord } from '../components/AccountManager';

export default function MyAccounts() {
  const [accounts, setAccounts] = useState<AccountRecord[]>([]);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [role, setRole] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadAccounts = async () => {
    const res = await getMyAccounts();
    setAccounts(res.accounts ?? []);
  };

  useEffect(() => {
    Promise.all([loadAccounts(), getProviders(), getMe()])
      .then(([, providersRes, me]) => {
        setProviders(providersRes.providers ?? []);
        setRole(me?.user?.role ?? '');
      })
      .catch((err: any) => setError(err.message))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <div className="p-4">Loading...</div>;
  if (error) return <div className="p-4 text-red-600">{error}</div>;

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Linked Accounts</h1>
          <p className="text-xs text-gray-500">
            Link your learning accounts. Use Sync to collect today&apos;s work and award credits.
          </p>
        </div>
        {role && (
          <Link to={role === 'admin' ? '/admin' : '/'} className="btn btn-secondary text-sm">
            Back
          </Link>
        )}
      </div>

      <div className="card">
        <AccountManager
          scope={{ kind: 'self' }}
          accounts={accounts}
          providers={providers}
          onChanged={loadAccounts}
        />
      </div>
    </div>
  );
}
