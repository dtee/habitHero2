/**
 * RuleBuilder — computes the desired AdGuard user-rule set from DB state.
 *
 * Every eligible device has an AdGuard persistent client named
 * `devices.adguard_client_name` (`hh-<device-name>`). Rules target that client
 * with the `$client=` modifier; group `$ctag` rules are no longer generated.
 *
 * Desired state per eligible device:
 *   - Whitelist: every enabled whitelist_domains row of the device's group →
 *     @@||domain^$client=<client_name>
 *   - Block-all: ||*$client=<client_name> iff there is no active redemption for
 *     the owner and the device is force-blocked or has no active bypass.
 *
 * Precedence:
 *   - An active redemption for the device's owner overrides every force-block:
 *     the device is unlocked while the pass is active.
 *   - Otherwise device.force_blackout OR owner.force_blackout OR
 *     group.force_blackout -> blocked (force-block still wins over bypasses).
 *   - Otherwise an active device/user/group bypass -> unlocked.
 *   - Otherwise blocked.
 */
import { many, one } from '../db/pool.js';
import { classifyIp, normalizeIp, normalizeMac } from '../services/deviceIdentity.js';

export interface DeviceRuleState {
  deviceId: string;
  deviceName: string;
  clientName: string;
  groupId: string;
  groupName: string;
  ownerUserId: string | null;
  eligible: boolean;
  blocked: boolean;
  /** True when blocked despite an active bypass (force-block wins). */
  forceBlocked: boolean;
  /** True when an active redemption overrides a force-block. */
  forceBlockOverridden: boolean;
  kind:
    | 'force_device'
    | 'force_user'
    | 'force_group'
    | 'device_bypass'
    | 'user_bypass'
    | 'group_bypass'
    | 'redemption'
    | 'blocked'
    | 'unconfigured';
  reason: string;
}

export interface DesiredRules {
  rules: string[];
  isBlocked: boolean;
  reason: string;
  devices: DeviceRuleState[];
}

export interface DeviceAccessInput {
  deviceForceBlackout: boolean;
  userForceBlackout: boolean;
  groupForceBlackout: boolean;
  hasActiveRedemption: boolean;
  hasDeviceBypass: boolean;
  hasUserBypass: boolean;
  hasGroupBypass: boolean;
}

export interface DeviceAccessDecision {
  blocked: boolean;
  forceBlocked: boolean;
  forceBlockOverridden: boolean;
  kind:
    | 'force_device'
    | 'force_user'
    | 'force_group'
    | 'device_bypass'
    | 'user_bypass'
    | 'group_bypass'
    | 'redemption'
    | 'blocked';
  reason: string;
}

export function whitelistRuleForClient(domain: string, clientName: string): string {
  return `@@||${domain}^$client=${clientName}`;
}

export function blockRuleForClient(clientName: string): string {
  return `||*$client=${clientName}`;
}

/** True when the live rule set currently blocks this managed client. */
export function rulesBlockClient(rules: string[], clientName: string): boolean {
  return rules.includes(blockRuleForClient(clientName));
}

/**
 * Evaluate a single device's effective access state. Pure function so the
 * precedence rules can be unit tested without a database.
 */
export function evaluateDeviceAccess(input: DeviceAccessInput): DeviceAccessDecision {
  const forceKind = input.deviceForceBlackout
    ? 'force_device'
    : input.userForceBlackout
      ? 'force_user'
      : input.groupForceBlackout
        ? 'force_group'
        : null;

  // An active redemption paid with credits overrides every force-block level.
  // The force-block flags are left set, so the block returns when the pass ends.
  if (forceKind && input.hasActiveRedemption) {
    return {
      blocked: false,
      forceBlocked: false,
      forceBlockOverridden: true,
      kind: 'redemption',
      reason: 'Active redemption (pass) overrides force-block',
    };
  }
  if (forceKind === 'force_device') {
    return { blocked: true, forceBlocked: true, forceBlockOverridden: false, kind: 'force_device', reason: 'Device force-block active' };
  }
  if (forceKind === 'force_user') {
    return { blocked: true, forceBlocked: true, forceBlockOverridden: false, kind: 'force_user', reason: 'User force-block active (all devices)' };
  }
  if (forceKind === 'force_group') {
    return { blocked: true, forceBlocked: true, forceBlockOverridden: false, kind: 'force_group', reason: 'Group force-blackout override active' };
  }
  if (input.hasDeviceBypass) {
    return { blocked: false, forceBlocked: false, forceBlockOverridden: false, kind: 'device_bypass', reason: 'Device bypass active' };
  }
  if (input.hasUserBypass) {
    return { blocked: false, forceBlocked: false, forceBlockOverridden: false, kind: 'user_bypass', reason: 'User bypass active (all devices)' };
  }
  if (input.hasGroupBypass) {
    return { blocked: false, forceBlocked: false, forceBlockOverridden: false, kind: 'group_bypass', reason: 'Group bypass active' };
  }
  if (input.hasActiveRedemption) {
    return { blocked: false, forceBlocked: false, forceBlockOverridden: false, kind: 'redemption', reason: 'Active redemption (pass)' };
  }
  return { blocked: true, forceBlocked: false, forceBlockOverridden: false, kind: 'blocked', reason: 'No active pass or bypass — blocked' };
}

interface DeviceRow {
  id: string;
  name: string;
  adguard_client_name: string;
  group_id: string;
  group_name: string;
  group_force_blackout: boolean;
  user_id: string | null;
  user_force_blackout: boolean | null;
  mac_address: string | null;
  ip_address: string | null;
  is_active: boolean;
  device_force_blackout: boolean;
}

export async function buildDesiredRules(): Promise<DesiredRules> {
  const devices = await many<DeviceRow>(
    `SELECT d.id, d.name, d.adguard_client_name, d.group_id, d.user_id,
            d.mac_address, host(d.ip_address) AS ip_address, d.is_active,
            d.force_blackout AS device_force_blackout,
            dg.name AS group_name, dg.force_blackout AS group_force_blackout,
            u.force_blackout AS user_force_blackout
     FROM devices d
     JOIN device_groups dg ON dg.id = d.group_id
     LEFT JOIN users u ON u.id = d.user_id
     WHERE d.is_active = true
     ORDER BY dg.name, d.name`
  );

  const rules: string[] = [];
  const states: DeviceRuleState[] = [];
  const reasons: string[] = [];

  for (const d of devices) {
    const clientName = d.adguard_client_name;
    const normalizedIp = normalizeIp(d.ip_address);
    const eligible = Boolean(
      normalizeMac(d.mac_address) || (normalizedIp && classifyIp(normalizedIp)?.isLan)
    );
    const whitelist = await many<{ domain: string }>(
      `SELECT domain FROM whitelist_domains
       WHERE group_id = $1 AND is_enabled = true
       ORDER BY domain`,
      [d.group_id]
    );

    const activeRedemption = d.user_id
      ? await one(
          `SELECT 1 FROM access_redemptions
           WHERE user_id = $1 AND status = 'ACTIVE' AND ends_at > now()
           LIMIT 1`,
          [d.user_id]
        )
      : undefined;
    const deviceBypass = await one(
      `SELECT 1 FROM manual_bypass
       WHERE device_id = $1 AND status = 'ACTIVE' AND (ends_at IS NULL OR ends_at > now())
       LIMIT 1`,
      [d.id]
    );
    const userBypass = d.user_id
      ? await one(
          `SELECT 1 FROM manual_bypass
           WHERE user_id = $1 AND status = 'ACTIVE' AND (ends_at IS NULL OR ends_at > now())
           LIMIT 1`,
          [d.user_id]
        )
      : undefined;
    const groupBypass = await one(
      `SELECT 1 FROM manual_bypass
       WHERE group_id = $1 AND status = 'ACTIVE' AND (ends_at IS NULL OR ends_at > now())
       LIMIT 1`,
      [d.group_id]
    );

    const decision = evaluateDeviceAccess({
      deviceForceBlackout: d.device_force_blackout,
      userForceBlackout: d.user_force_blackout === true,
      groupForceBlackout: d.group_force_blackout,
      hasActiveRedemption: Boolean(activeRedemption),
      hasDeviceBypass: Boolean(deviceBypass),
      hasUserBypass: Boolean(userBypass),
      hasGroupBypass: Boolean(groupBypass),
    });

    if (eligible) {
      for (const w of whitelist) {
        rules.push(whitelistRuleForClient(w.domain, clientName));
      }
      if (decision.blocked) {
        rules.push(blockRuleForClient(clientName));
      }
    }

    const state: DeviceRuleState = {
      deviceId: d.id,
      deviceName: d.name,
      clientName,
      groupId: d.group_id,
      groupName: d.group_name,
      ownerUserId: d.user_id,
      eligible,
      blocked: decision.blocked,
      forceBlocked: decision.forceBlocked,
      forceBlockOverridden: decision.forceBlockOverridden,
      kind: eligible ? decision.kind : 'unconfigured',
      reason: eligible ? decision.reason : 'No internal IP or MAC — no AdGuard client',
    };
    states.push(state);

    if (eligible) {
      reasons.push(`${d.name}: ${state.reason}`);
    }
  }

  return {
    rules,
    isBlocked: states.some((s) => s.eligible && s.blocked),
    reason: reasons.join('; '),
    devices: states,
  };
}
