/** Provider adapter contract used by the generic account automation loop. */

export interface WorkTypeConfig {
  id: string;
  name: string;
  automation_key: string;
  credit_per_unit: number;
  daily_cap_units: string | null;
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
}

export interface AccountCheckResult {
  items: WorkTypeObservation[];
  /** Updated secret (for example refreshed Khan cookies), if it changed. */
  refreshedSecret?: string;
}

export interface ProviderAdapter {
  provider: string;
  label: string;
  supportsWorkType(automationKey: string): boolean;
  checkAccount(context: AccountCheckContext): Promise<AccountCheckResult>;
}
