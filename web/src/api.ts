/**
 * Thin API client — all fetch calls with JSON + credentials.
 */
const BASE = '';

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export async function api(path: string, options: RequestInit = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
    credentials: 'include',
  });
  if (res.status === 401 && !path.startsWith('/auth/')) {
    // Session expired or missing: hand off to the server-side Pocket ID flow.
    window.location.assign('/auth/login');
    throw new Error('Session expired — redirecting to sign-in');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(body.error ?? `HTTP ${res.status}`, res.status, body.code);
  }
  return res.json();
}

export async function logout() {
  return api('/auth/logout', { method: 'POST' });
}

export async function getMe() {
  return api('/api/me');
}

export async function getPackages() {
  return api('/api/packages');
}

export async function redeem(packageId: string) {
  return api('/api/redemptions', {
    method: 'POST',
    body: JSON.stringify({ packageId }),
  });
}

export async function submitWork(
  workTypeId: string,
  units: number,
  note?: string,
  opts?: { workDate?: string; idempotencyKey?: string }
) {
  return api('/api/submissions', {
    method: 'POST',
    body: JSON.stringify({
      workTypeId,
      units,
      note,
      workDate: opts?.workDate,
      idempotencyKey: opts?.idempotencyKey,
    }),
  });
}

export async function editSubmission(
  id: string,
  data: { units?: number; note?: string; workTypeId?: string; workDate?: string }
) {
  return api(`/api/submissions/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
}

export async function cancelSubmission(id: string, reason?: string) {
  return api(`/api/submissions/${id}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

export async function runAutoCheck() {
  return api('/api/automation/run', { method: 'POST' });
}

export async function getHistory() {
  return api('/api/history');
}

// Admin
export async function getSubmissions() {
  return api('/api/admin/submissions');
}

export async function approveSubmission(
  id: string,
  opts?: { awardedCredits?: number; note?: string }
) {
  return api(`/api/admin/submissions/${id}/approve`, {
    method: 'POST',
    body: JSON.stringify({ awardedCredits: opts?.awardedCredits, note: opts?.note }),
  });
}

export async function rejectSubmission(id: string, note: string) {
  return api(`/api/admin/submissions/${id}/reject`, {
    method: 'POST',
    body: JSON.stringify({ note }),
  });
}

export async function getCalendar(date?: string) {
  return api(`/api/admin/calendar${date ? `?date=${date}` : ''}`);
}

export async function getCalendarView(params: {
  view: string;
  date?: string;
  userId?: string;
  days?: number;
}) {
  const q = new URLSearchParams();
  q.set('view', params.view);
  if (params.date) q.set('date', params.date);
  if (params.userId) q.set('userId', params.userId);
  if (params.days) q.set('days', String(params.days));
  return api(`/api/calendar?${q.toString()}`);
}

export async function createOverride(userId: string, delta: number, reason: string) {
  return api('/api/admin/overrides', {
    method: 'POST',
    body: JSON.stringify({ userId, delta, reason }),
  });
}

export interface AccessTarget {
  groupId?: string;
  userId?: string;
  deviceId?: string;
}

export async function createBypass(target: AccessTarget, minutes: number | null, reason: string) {
  return api('/api/admin/bypass', {
    method: 'POST',
    body: JSON.stringify({ ...target, minutes, forever: minutes === null, reason }),
  });
}

export async function forceBlackout(enabled: boolean, target: AccessTarget = {}) {
  return api('/api/admin/force-blackout', {
    method: 'POST',
    body: JSON.stringify({ ...target, enabled }),
  });
}

export async function getWhitelist() {
  return api('/api/admin/whitelist');
}

export async function addWhitelist(groupId: string, domain: string, category?: string) {
  return api('/api/admin/whitelist', {
    method: 'POST',
    body: JSON.stringify({ groupId, domain, category }),
  });
}

export async function removeWhitelist(id: string) {
  return api(`/api/admin/whitelist/${id}`, { method: 'DELETE' });
}

export async function getWorkTypes() {
  return api('/api/admin/work-types');
}

export async function saveWorkType(data: Record<string, unknown>) {
  return api('/api/admin/work-types', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function getWorkCategories() {
  return api('/api/admin/work-categories');
}

export async function addWorkCategory(name: string) {
  return api('/api/admin/work-categories', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
}

export async function updateWorkCategory(id: string, patch: { name?: string; sortOrder?: number }) {
  return api(`/api/admin/work-categories/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export async function deleteWorkCategory(id: string) {
  return api(`/api/admin/work-categories/${id}`, { method: 'DELETE' });
}

export async function getPackagesAdmin() {
  return api('/api/admin/packages');
}

export async function savePackage(data: Record<string, unknown>) {
  return api('/api/admin/packages', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function getDevices() {
  return api('/api/admin/devices');
}

export async function saveDevice(data: Record<string, unknown>) {
  return api('/api/admin/devices', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateDevice(id: string, data: Record<string, unknown>) {
  return api(`/api/admin/devices/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
}

export async function deleteDevice(id: string) {
  return api(`/api/admin/devices/${id}`, { method: 'DELETE' });
}

export async function getDeviceCheck() {
  return api('/api/admin/devices/check');
}

export async function syncDevices() {
  return api('/api/admin/devices/sync', { method: 'POST' });
}

export async function syncMacsFromOpnsense() {
  return api('/api/admin/devices/sync-mac', { method: 'POST' });
}

export async function syncStateFromAdguard() {
  return api('/api/admin/devices/sync-state', { method: 'POST' });
}

export async function getAutomationRuns() {
  return api('/api/admin/automation');
}

export async function getSettings() {
  return api('/api/admin/settings');
}

export async function saveSetting(key: string, value: string, isSecret: boolean) {
  return api('/api/admin/settings', {
    method: 'POST',
    body: JSON.stringify({ key, value, isSecret }),
  });
}

export async function testConnections(overrides: Record<string, string> = {}) {
  return api('/api/admin/settings/test', {
    method: 'POST',
    body: JSON.stringify(overrides),
  });
}

export async function getNetworkStatus() {
  return api('/api/admin/network-status');
}

export async function syncAdguard() {
  return api('/api/admin/sync', { method: 'POST' });
}

// Admin: users & per-user linked accounts (multiple per provider allowed)
export interface ProviderInfo {
  id: string;
  label: string;
  identifierHint: string;
  requiresSecret: boolean;
}

export interface AccountInput {
  provider: string;
  label?: string;
  identifier: string;
  secret?: string;
}

export interface AccountUpdate {
  provider?: string;
  label?: string;
  identifier?: string;
  secret?: string;
  clearSecret?: boolean;
  isActive?: boolean;
}

export async function getProviders(): Promise<{ providers: ProviderInfo[] }> {
  return api('/api/providers');
}

// Self-service linked accounts (any signed-in user, own accounts only)
export async function getMyAccounts() {
  return api('/api/accounts');
}

export async function saveMyAccount(data: AccountInput) {
  return api('/api/accounts', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateMyAccount(accountId: string, data: AccountUpdate) {
  return api(`/api/accounts/${accountId}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
}

export async function deleteMyAccount(accountId: string) {
  return api(`/api/accounts/${accountId}`, {
    method: 'DELETE',
  });
}

export async function syncMyAccount(accountId: string) {
  return api(`/api/accounts/${accountId}/sync`, { method: 'POST' });
}

export async function getUsers() {
  return api('/api/admin/users');
}

export async function saveUserAccount(
  userId: string,
  data: AccountInput
) {
  return api(`/api/admin/users/${userId}/accounts`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateUserAccount(
  userId: string,
  accountId: string,
  data: AccountUpdate
) {
  return api(`/api/admin/users/${userId}/accounts/${accountId}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
}

export async function deleteUserAccount(userId: string, accountId: string) {
  return api(`/api/admin/users/${userId}/accounts/${accountId}`, {
    method: 'DELETE',
  });
}

export async function syncUserAccount(userId: string, accountId: string) {
  return api(`/api/admin/users/${userId}/accounts/${accountId}/sync`, {
    method: 'POST',
  });
}
