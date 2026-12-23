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
  /** Time this sync run started, used for household-day and earning-window checks. */
  now: Date;
}

export interface WorkTypeObservation {
  workTypeId: string;
  units: number;
  evidence: Record<string, unknown>;
  nextWatermark: WatermarkState;
  /** Site attributes collected for this work item (e.g. lessons, time today). */
  attributes?: Record<string, string | number>;
}

/** A watermark-only advance that awards no work (for example the daily sleep-window reset). */
export interface WatermarkUpdate {
  workTypeId: string;
  watermark: WatermarkState;
}

export interface AccountCheckResult {
  items: WorkTypeObservation[];
  /** Site attributes collected for the account today, shown even with no new work. */
  attributes?: Record<string, string | number>;
  /** Updated secret (for example refreshed Khan cookies), if it changed. */
  refreshedSecret?: string;
  /** Watermarks to persist without creating a work item. */
  watermarkUpdates?: WatermarkUpdate[];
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
