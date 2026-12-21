/**
 * RuleBuilder — computes the desired AdGuard user-rule set from DB state.
 *
 * Desired state = f(device_groups.force_blackout, access_redemptions, manual_bypass, whitelist_domains)
 *
 * Rules:
 *   - Whitelist: every enabled whitelist_domains row → @@||domain^$ctag=<group_ctag>
 *   - Block-all: ||*$ctag=<group_ctag> iff the group is LOCKED
 *   - LOCKED = force_blackout OR (no ACTIVE redemption AND no ACTIVE bypass for the group)
 *   - manual_bypass takes precedence over redemption expiry (separate state machines)
 */
import { query, many, one } from '../db/pool.js';

export interface DesiredRules {
  rules: string[];
  isBlocked: boolean;
  reason: string;
}

export async function buildDesiredRules(): Promise<DesiredRules> {
  const groups = await many<{ id: string; name: string; adguard_ctag: string; force_blackout: boolean }>(
    `SELECT id, name, adguard_ctag, force_blackout FROM device_groups ORDER BY name`
  );

  const rules: string[] = [];
  let anyBlocked = false;
  const reasons: string[] = [];

  for (const group of groups) {
    const ctag = group.adguard_ctag;

    // Whitelist rules (always pushed, regardless of block state)
    const whitelist = await many<{ domain: string }>(
      `SELECT domain FROM whitelist_domains
       WHERE group_id = $1 AND is_enabled = true
       ORDER BY domain`,
      [group.id]
    );
    for (const w of whitelist) {
      rules.push(`@@||${w.domain}^$ctag=${ctag}`);
    }

    // Determine block state for this group
    const activeRedemption = await one(
      `SELECT 1 FROM access_redemptions
       WHERE group_id = $1 AND status = 'ACTIVE' AND ends_at > now()`,
      [group.id]
    );
    const activeBypass = await one(
      `SELECT 1 FROM manual_bypass
       WHERE group_id = $1 AND status = 'ACTIVE' AND (ends_at IS NULL OR ends_at > now())`,
      [group.id]
    );

    const shouldBlock = group.force_blackout || (!activeRedemption && !activeBypass);

    if (shouldBlock) {
      rules.push(`||*$ctag=${ctag}`);
      anyBlocked = true;
      if (group.force_blackout) {
        reasons.push(`${group.name}: force_blackout override active`);
      } else if (!activeRedemption && activeBypass) {
        reasons.push(`${group.name}: emergency bypass active`);
      } else {
        reasons.push(`${group.name}: no active pass or bypass — blackout`);
      }
    } else {
      if (activeBypass) {
        reasons.push(`${group.name}: emergency bypass active`);
      } else {
        reasons.push(`${group.name}: redemption active — internet unlocked`);
      }
    }
  }

  return {
    rules,
    isBlocked: anyBlocked,
    reason: reasons.join('; '),
  };
}
