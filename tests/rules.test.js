import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_RULES, evaluateRules } from '../src/rules.js';

describe('JSON Rule Table (evaluateRules)', () => {
  it('pauses when notSelfConsumption is true (highest priority)', () => {
    const matched = evaluateRules(DEFAULT_RULES, {
      notSelfConsumption: true,
      windowTargetPositive: true,
      socBelowTarget: true,
      solarShortOfTarget: true,
      jitReached: true
    });
    assert.equal(matched.id, 'app-guard');
    assert.equal(matched.action, 'PAUSE');
  });

  it('chooses jit-grid-buy over ev-super-off-peak-hold when JIT time is reached', () => {
    const matched = evaluateRules(DEFAULT_RULES, {
      notSelfConsumption: false,
      windowTargetPositive: true,
      socBelowTarget: true,
      solarShortOfTarget: true,
      jitReached: true,
      effectiveHoldEv: true,
      isSuperOffPeak: true,
      reserveNeedsBump: true
    });
    assert.equal(matched.id, 'jit-grid-buy');
    assert.equal(matched.action, 'CHARGE_FROM_GRID');
  });

  it('chooses ev-super-off-peak-hold when EV is detected and not yet buying', () => {
    const matched = evaluateRules(DEFAULT_RULES, {
      notSelfConsumption: false,
      windowTargetPositive: false,
      effectiveHoldEv: true,
      isSuperOffPeak: true,
      reserveNeedsBump: true
    });
    assert.equal(matched.id, 'ev-super-off-peak-hold');
    assert.equal(matched.action, 'HOLD_BATTERY_GRID_LOAD');
  });

  it('restores 5% reserve when outside Super Off-Peak', () => {
    const matched = evaluateRules(DEFAULT_RULES, {
      notSelfConsumption: false,
      shouldRestoreFivePercent: true
    });
    assert.equal(matched.id, 'restore-5-percent');
    assert.equal(matched.action, 'RETURN_TO_NORMAL');
  });

  it('falls back to default HOLD when no rule matches', () => {
    const matched = evaluateRules(DEFAULT_RULES, {
      notSelfConsumption: false
    });
    assert.equal(matched.action, 'HOLD');
  });
});
