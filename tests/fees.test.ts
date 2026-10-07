import assert from 'node:assert/strict';
import { test } from 'node:test';
import { feeAtPrice, isSupportedFeeSchedule, takerFee } from '../src/strategy/fees.ts';

const STD = { feeType: 'quadratic', multiplier: 1 };

test('proposal fee examples', () => {
  assert.equal(feeAtPrice(2, 5000, STD), 400); // raw $0.035 -> $0.04
  assert.equal(feeAtPrice(6, 5000, STD), 1100); // raw $0.105 -> $0.11
  assert.equal(feeAtPrice(4, 7500, STD), 600); // raw $0.0525 -> $0.06
});

test('exact cent amounts are not rounded up', () => {
  // 0.07 x 100 x 0.5 x 0.5 = $1.75 exactly
  assert.equal(feeAtPrice(100, 5000, STD), 17500);
});

test('fee multiplier scales the fee', () => {
  // 0.07 x 0.5 x 100 x 0.25 = $0.875 -> $0.88
  assert.equal(feeAtPrice(100, 5000, { feeType: 'quadratic', multiplier: 0.5 }), 8800);
  assert.equal(feeAtPrice(100, 5000, { feeType: 'quadratic', multiplier: 0 }), 0);
});

test('fee over several fills is rounded once', () => {
  // 1 @ 0.50 (0.0175) + 1 @ 0.51 (0.017493) = 0.034993 -> $0.04
  assert.equal(takerFee([{ price: 5000, contracts: 1 }, { price: 5100, contracts: 1 }], STD), 400);
});

test('zero contracts cost nothing', () => {
  assert.equal(feeAtPrice(0, 5000, STD), 0);
});

test('unknown fee schedules are rejected', () => {
  assert.equal(isSupportedFeeSchedule({ feeType: 'flat', multiplier: 1 }), false);
  assert.equal(isSupportedFeeSchedule({ feeType: 'quadratic', multiplier: NaN }), false);
  assert.throws(() => feeAtPrice(1, 5000, { feeType: 'flat', multiplier: 1 }));
});
