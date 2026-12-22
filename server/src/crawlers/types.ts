/** Provider adapter contract used by the generic account automation loop. */

export interface WorkTypeConfig {
  id: string;
  name: string;
  automation_key: string;
  credit_per_unit: number;
  daily_cap_units: string | null;
  cap_mode?: string;
  auto_approve: boolean;
  verification_mode: string;
}

export interface WatermarkState {
  lastSyncedAt: Date;
  lastCounter: number;
  syncedDay: string;
}

export interface AccountContext {
  id: string;
  userId: string;
  provider: string;
  label: string | null;
  identifier: string;
  secret: string | null;
}

export interface AccountCheckContext {
  account: AccountContext;
  workTypes: WorkTypeConfig[];
  timezone: string;
  watermarks: Map<string, WatermarkState | null>;
}

export interface WorkTypeObservation {
  workTypeId: string;
  units: number;
  evidence: Record<string, unknown>;
  nextWatermark: WatermarkState;
  /** Site attributes collected for this work item (e.g. lessons, time today). */
  attributes?: Record<string, string | number>;
}

export interface AccountCheckResult {
  items: WorkTypeObservation[];
  /** Site attributes collected for the account today, shown even with no new work. */
  attributes?: Record<string, string | number>;
  /** Updated secret (for example refreshed Khan cookies), if it changed. */
  refreshedSecret?: string;
}

export interface ProviderAdapter {
  provider: string;
  label: string;
  /** Placeholder/help text for the account identifier field. */
  identifierHint?: string;
  /** True when the provider needs a saved session/cookie secret. */
  requiresSecret?: boolean;
  supportsWorkType(automationKey: string): boolean;
  checkAccount(context: AccountCheckContext): Promise<AccountCheckResult>;
}
