import React, { useState } from 'react';
import {
  deleteMyAccount,
  deleteUserAccount,
  saveMyAccount,
  saveUserAccount,
  syncMyAccount,
  syncUserAccount,
  updateMyAccount,
  updateUserAccount,
  type ProviderInfo,
} from '../api';

export interface AccountRecord {
  id: string;
  provider: string;
  label: string | null;
  identifier: string;
  hasSecret: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export type AccountScope = { kind: 'self' } | { kind: 'admin'; userId: string };

interface AccountManagerProps {
  scope: AccountScope;
  accounts: AccountRecord[];
  providers: ProviderInfo[];
  onChanged: () => void | Promise<void>;
}

interface AccountForm {
  provider: string;
  label: string;
  identifier: string;
  secret: string;
  isActive: boolean;
}

interface ResultLine {
  text: string;
  tone: 'good' | 'bad' | 'muted';
}

const EMPTY_FORM: AccountForm = {
  provider: '',
  label: '',
  identifier: '',
  secret: '',
  isActive: true,
};

const KHAN_COOKIE_SNIPPET = `copy(
  document.cookie
    .split('; ')
    .filter(Boolean)
    .map(pair => {
      const i = pair.indexOf('=');
      return {
        name: pair.slice(0, i),
        value: pair.slice(i + 1),
        domain: location.hostname,
        path: '/'
      };
    })
);`;

function formatAttributes(attrs: unknown): string {
  if (!attrs || typeof attrs !== 'object') return '';
  return Object.entries(attrs as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== 'unknown')
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(' · ');
}

function formatSyncResult(res: any, fallbackLabel: string): ResultLine[] {
  const account = Array.isArray(res?.accounts) ? res.accounts[0] : undefined;
  const who = `${account?.provider ?? 'account'}${account?.label ? ` (${account.label})` : ''}`;
  if (!account) {
    return [{ text: res?.error || `Sync failed for ${fallbackLabel}`, tone: 'bad' }];
  }
  if (account.status === 'error') {
    return [{ text: `${who}: ${account.error ?? 'check failed'}`, tone: 'bad' }];
  }
  if (account.status === 'skipped') {
    return [{ text: `${who}: ${account.note ?? 'skipped'}`, tone: 'muted' }];
  }
  const attrs = formatAttributes(account.attributes);
  const lines: ResultLine[] = [];
  if (account.credits > 0) {
    lines.push({
      text: `Synced ${who}: +${account.credits} credits${attrs ? ` · ${attrs}` : ''}`,
      tone: 'good',
    });
  } else {
    lines.push({
      text: `No new work (${who})${attrs ? ` · ${attrs}` : ''}`,
      tone: 'muted',
    });
  }
  if (Array.isArray(account.work)) {
    for (const w of account.work) {
      const wAttrs = formatAttributes(w.attributes);
      lines.push({
        text: `${w.name}: ${wAttrs ? `${wAttrs} → ` : ''}+${w.credits} cr`,
        tone: 'muted',
      });
    }
  }
  return lines;
}

export default function AccountManager({
  scope,
  accounts,
  providers,
  onChanged,
}: AccountManagerProps) {
  const [form, setForm] = useState<AccountForm>({ ...EMPTY_FORM });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [syncResults, setSyncResults] = useState<Record<string, ResultLine[]>>({});
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const copySnippet = async () => {
    try {
      await navigator.clipboard.writeText(KHAN_COOKIE_SNIPPET);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 2000);
    } catch {
      setMessage('Could not copy automatically — select and copy the snippet manually.');
    }
  };

  const editingAccount = editingId ? accounts.find((a) => a.id === editingId) : undefined;
  const legacyProvider = editingAccount ? editingAccount.provider : '';
  const providerOptions: ProviderInfo[] = [...providers];
  if (legacyProvider && !providerOptions.some((p) => p.id === legacyProvider)) {
    providerOptions.push({
      id: legacyProvider,
      label: legacyProvider,
      identifierHint: 'Profile URL or username',
      requiresSecret: legacyProvider === 'khan_academy',
    });
  }

  const selectedProvider = form.provider || providerOptions[0]?.id || '';
  const providerMeta = providerOptions.find((p) => p.id === selectedProvider);
  const showSecret = Boolean(providerMeta?.requiresSecret);
  const identifierPlaceholder = providerMeta?.identifierHint ?? 'Profile URL or username';

  const providerLabel = (id: string) => providers.find((p) => p.id === id)?.label ?? id;

  const patchForm = (patch: Partial<AccountForm>) => setForm((prev) => ({ ...prev, ...patch }));

  const resetForm = () => {
    setForm({ ...EMPTY_FORM });
    setEditingId(null);
  };

  const handleSave = async () => {
    const provider = selectedProvider.trim();
    if (!provider || !form.identifier.trim()) return;
    setBusyId(editingId ?? 'new');
    setMessage('');
    try {
      const secret = form.secret.trim();
      if (editingId) {
        const data = {
          provider,
          label: form.label.trim(),
          identifier: form.identifier.trim(),
          isActive: form.isActive,
          ...(secret ? { secret } : {}),
        };
        if (scope.kind === 'self') await updateMyAccount(editingId, data);
        else await updateUserAccount(scope.userId, editingId, data);
        setMessage(`Updated ${provider} account`);
      } else {
        const data = {
          provider,
          label: form.label.trim() || undefined,
          identifier: form.identifier.trim(),
          ...(secret ? { secret } : {}),
        };
        if (scope.kind === 'self') await saveMyAccount(data);
        else await saveUserAccount(scope.userId, data);
        setMessage(`Added ${provider} account`);
      }
      resetForm();
      await onChanged();
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (account: AccountRecord) => {
    setBusyId(account.id);
    setMessage('');
    try {
      if (scope.kind === 'self') await deleteMyAccount(account.id);
      else await deleteUserAccount(scope.userId, account.id);
      setMessage(`Removed ${account.provider} account`);
      if (editingId === account.id) resetForm();
      await onChanged();
    } catch (err: any) {
      setMessage(`Error: ${err.message}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleSync = async (account: AccountRecord) => {
    setSyncingId(account.id);
    setMessage('');
    try {
      const res =
        scope.kind === 'self'
          ? await syncMyAccount(account.id)
          : await syncUserAccount(scope.userId, account.id);
      setSyncResults((prev) => ({
        ...prev,
        [account.id]: formatSyncResult(res, account.label || account.provider),
      }));
      await onChanged();
    } catch (err: any) {
      setSyncResults((prev) => ({
        ...prev,
        [account.id]: [{ text: `Sync error: ${err.message}`, tone: 'bad' }],
      }));
    } finally {
      setSyncingId(null);
    }
  };

  const startEdit = (account: AccountRecord) => {
    setEditingId(account.id);
    setForm({
      provider: account.provider,
      label: account.label ?? '',
      identifier: account.identifier,
      secret: '',
      isActive: account.isActive,
    });
  };

  return (
    <div>
      {message && (
        <div className="mb-2 rounded-lg bg-gray-50 px-3 py-2">
          <p className="text-sm font-medium">{message}</p>
        </div>
      )}

      {/* Existing linked accounts */}
      <div className="space-y-2 mb-3">
        {accounts.length === 0 && <p className="text-sm text-gray-500">No linked accounts yet.</p>}
        {accounts.map((account) => {
          const lines = syncResults[account.id] ?? [];
          const rowBusy = busyId === account.id || syncingId === account.id;
          return (
            <div key={account.id} className="bg-gray-50 rounded-lg p-2">
              <div className="flex justify-between items-start gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    <span className="text-xs bg-gray-200 text-gray-700 px-2 py-0.5 rounded mr-2">
                      {providerLabel(account.provider)}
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
                <div className="flex flex-wrap gap-1 shrink-0 justify-end">
                  <button
                    onClick={() => handleSync(account)}
                    disabled={rowBusy || !account.isActive}
                    className="btn btn-primary text-xs"
                    title={
                      !account.isActive
                        ? 'Account is inactive — activate it before syncing'
                        : 'Sync today\'s work and credits for this account'
                    }
                  >
                    {syncingId === account.id ? 'Syncing...' : 'Sync'}
                  </button>
                  <button
                    onClick={() => startEdit(account)}
                    disabled={rowBusy}
                    className="btn btn-secondary text-xs"
                  >
                    Edit
                  </button>
                  <button
                    onClick={() => handleRemove(account)}
                    disabled={rowBusy}
                    className="btn btn-danger text-xs"
                  >
                    Remove
                  </button>
                </div>
              </div>
              {lines.length > 0 && (
                <div className="mt-2 space-y-0.5 border-t border-gray-200 pt-2">
                  {lines.map((line, idx) => (
                    <p
                      key={idx}
                      className={`text-xs ${
                        line.tone === 'good'
                          ? 'text-green-600'
                          : line.tone === 'bad'
                            ? 'text-red-600'
                            : 'text-gray-500'
                      }`}
                    >
                      {line.text}
                    </p>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Add / edit an account */}
      <div className="border-t pt-3">
        <p className="text-xs font-medium text-gray-600 mb-2">
          {editingId ? 'Edit account' : 'Add an account'}
        </p>
        <div className="space-y-2">
          <div className="flex gap-2">
            <select
              value={selectedProvider}
              onChange={(e) => patchForm({ provider: e.target.value })}
              className="w-1/3 border rounded-lg px-3 py-2 text-sm bg-white"
              aria-label="Provider"
            >
              {providerOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={form.label}
              onChange={(e) => patchForm({ label: e.target.value })}
              placeholder="Label (optional, e.g. School Khan)"
              className="flex-1 border rounded-lg px-3 py-2 text-sm"
            />
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={form.identifier}
              onChange={(e) => patchForm({ identifier: e.target.value })}
              placeholder={identifierPlaceholder}
              className="flex-1 border rounded-lg px-3 py-2 text-sm"
            />
            {editingId && (
              <label className="flex items-center gap-1 text-xs text-gray-600 shrink-0">
                <input
                  type="checkbox"
                  checked={form.isActive}
                  onChange={(e) => patchForm({ isActive: e.target.checked })}
                />
                Active
              </label>
            )}
          </div>
          {showSecret && (
            <div className="grid gap-3 md:grid-cols-2">
              <div>
                <textarea
                  value={form.secret}
                  onChange={(e) => patchForm({ secret: e.target.value })}
                  placeholder={
                    editingId
                      ? 'Paste new Cookie header or cookie JSON (leave blank to keep the saved session)'
                      : 'Paste the copied Cookie header or cookie JSON here'
                  }
                  rows={8}
                  className="w-full border rounded-lg px-3 py-2 text-xs font-mono"
                />
                <p className="text-xs text-gray-500 mt-1">
                  Session cookies are stored encrypted and never shown again.
                </p>
              </div>
              <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs text-gray-700">
                <p className="font-semibold text-blue-800 mb-1">
                  How to get Khan Academy cookies
                </p>
                <ol className="list-decimal pl-4 space-y-0.5 mb-2">
                  <li>
                    Sign in at{' '}
                    <a
                      href="https://www.khanacademy.org"
                      target="_blank"
                      rel="noreferrer"
                      className="text-blue-700 underline"
                    >
                      khanacademy.org
                    </a>
                    .
                  </li>
                  <li>
                    Open the browser Developer Tools (press F12), go to the{' '}
                    <span className="font-medium">Network</span> tab, and reload the page.
                  </li>
                  <li>
                    Click any request to <span className="font-mono">www.khanacademy.org</span>{' '}
                    (for example the page itself or a request named{' '}
                    <span className="font-mono">progress</span>).
                  </li>
                  <li>
                    Under <span className="font-medium">Request Headers</span>, find the{' '}
                    <span className="font-mono">cookie</span> line, select its whole value and copy
                    it.
                  </li>
                  <li>
                    Paste it into the cookies box on the left. Raw{' '}
                    <span className="font-mono">name=value; ...</span> text is accepted.
                  </li>
                </ol>
                <p className="mt-2 text-[11px] text-gray-500">
                  The Network tab shows HttpOnly login cookies too. The console snippet below only
                  sees cookies readable by page scripts, so it may miss the login cookie.
                </p>
                <details className="mt-2">
                  <summary className="cursor-pointer text-[11px] text-blue-700 underline">
                    Console snippet (alternative)
                  </summary>
                  <div className="relative mt-1">
                    <pre className="bg-white border border-blue-200 rounded p-2 pr-20 overflow-x-auto text-[11px] leading-snug font-mono whitespace-pre">
                      {KHAN_COOKIE_SNIPPET}
                    </pre>
                    <button
                      type="button"
                      onClick={copySnippet}
                      className="btn btn-secondary absolute top-2 right-2 text-[11px] px-2 py-1"
                    >
                      {copiedSnippet ? 'Copied!' : 'Copy'}
                    </button>
                  </div>
                </details>
                <p className="mt-2 text-[11px] text-gray-500">
                  Refresh these cookies if Sync reports that the session expired.
                </p>
              </div>
            </div>
          )}
          <div className="flex gap-2">
            <button
              onClick={handleSave}
              disabled={busyId !== null || !selectedProvider || !form.identifier.trim()}
              className="btn btn-primary"
            >
              {busyId !== null && busyId === (editingId ?? 'new')
                ? 'Saving...'
                : editingId
                  ? 'Save changes'
                  : 'Add account'}
            </button>
            {editingId && (
              <button onClick={resetForm} disabled={busyId !== null} className="btn btn-secondary">
                Cancel
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
