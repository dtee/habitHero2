/**
 * Unit tests for per-device AdGuard client rules and effective access state.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  blockRuleForClient,
  whitelistRuleForClient,
  rulesBlockClient,
  evaluateDeviceAccess,
} from './ruleBuilder.js';

const noAccess = {
  deviceForceBlackout: false,
  userForceBlackout: false,
  groupForceBlackout: false,
  hasActiveRedemption: false,
  hasDeviceBypass: false,
  hasUserBypass: false,
  hasGroupBypass: false,
};

describe('Per-device AdGuard rules', () => {
  it('builds whitelist and block rules targeting the client name', () => {
    assert.strictEqual(
      whitelistRuleForClient('khanacademy.org', 'hh-raiden-ipad'),
      '@@||khanacademy.org^$client=hh-raiden-ipad'
    );
    assert.strictEqual(blockRuleForClient('hh-raiden-ipad'), '||*$client=hh-raiden-ipad');
  });

  it('recognizes the catch-all block rule for the exact client only', () => {
    const rules = ['@@||khanacademy.org^$client=hh-raiden-ipad', '||*$client=hh-raiden-ipad'];
    assert.strictEqual(rulesBlockClient(rules, 'hh-raiden-ipad'), true);
    assert.strictEqual(rulesBlockClient(rules, 'hh-raiden-phone'), false);
  });

  it('treats whitelist-only rules as unlocked', () => {
    const rules = ['@@||khanacademy.org^$client=hh-raiden-ipad'];
    assert.strictEqual(rulesBlockClient(rules, 'hh-raiden-ipad'), false);
  });
});

describe('Effective device access precedence', () => {
  it('blocks by default', () => {
    const d = evaluateDeviceAccess(noAccess);
    assert.strictEqual(d.blocked, true);
    assert.strictEqual(d.kind, 'blocked');
  });

  it('unlocks with an active redemption, device bypass, user bypass, or group bypass', () => {
    assert.strictEqual(evaluateDeviceAccess({ ...noAccess, hasActiveRedemption: true }).blocked, false);
    assert.strictEqual(evaluateDeviceAccess({ ...noAccess, hasDeviceBypass: true }).blocked, false);
    assert.strictEqual(evaluateDeviceAccess({ ...noAccess, hasUserBypass: true }).blocked, false);
    assert.strictEqual(evaluateDeviceAccess({ ...noAccess, hasGroupBypass: true }).blocked, false);
  });

  it('lets an active redemption override every force-block level', () => {
    for (const key of ['deviceForceBlackout', 'userForceBlackout', 'groupForceBlackout'] as const) {
      const d = evaluateDeviceAccess({ ...noAccess, [key]: true, hasActiveRedemption: true });
      assert.strictEqual(d.blocked, false);
      assert.strictEqual(d.kind, 'redemption');
      assert.strictEqual(d.forceBlocked, false);
      assert.strictEqual(d.forceBlockOverridden, true);
    }
  });

  it('lets device, user, and group force-block win over bypasses when no redemption is active', () => {
    const allBypasses = {
      ...noAccess,
      hasDeviceBypass: true,
      hasUserBypass: true,
      hasGroupBypass: true,
    };
    for (const key of ['deviceForceBlackout', 'userForceBlackout', 'groupForceBlackout'] as const) {
      const d = evaluateDeviceAccess({ ...allBypasses, [key]: true });
      assert.strictEqual(d.blocked, true);
      assert.strictEqual(d.forceBlocked, true);
      assert.strictEqual(d.forceBlockOverridden, false);
    }
  });

  it('reports an active redemption as the unlock source when it overrides a force-block', () => {
    const d = evaluateDeviceAccess({
      ...noAccess,
      userForceBlackout: true,
      hasActiveRedemption: true,
      hasUserBypass: true,
    });
    assert.strictEqual(d.blocked, false);
    assert.strictEqual(d.kind, 'redemption');
    assert.strictEqual(d.forceBlockOverridden, true);
  });

  it('prefers the narrowest applicable force-block label', () => {
    assert.strictEqual(
      evaluateDeviceAccess({ ...noAccess, deviceForceBlackout: true, userForceBlackout: true }).kind,
      'force_device'
    );
    assert.strictEqual(
      evaluateDeviceAccess({ ...noAccess, userForceBlackout: true, groupForceBlackout: true }).kind,
      'force_user'
    );
    assert.strictEqual(
      evaluateDeviceAccess({ ...noAccess, groupForceBlackout: true }).kind,
      'force_group'
    );
  });

  it('reports the unlock source for display', () => {
    assert.strictEqual(
      evaluateDeviceAccess({ ...noAccess, hasActiveRedemption: true }).kind,
      'redemption'
    );
    assert.strictEqual(
      evaluateDeviceAccess({ ...noAccess, hasActiveRedemption: true, hasUserBypass: true }).kind,
      'user_bypass'
    );
  });
});
