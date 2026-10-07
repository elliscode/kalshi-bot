import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dollarsToTicks as $ } from '../src/money.ts';
import { tierFor } from '../src/strategy/sizing.ts';

test('tier boundaries', () => {
  const cases: [number, number][] = [
    [9.99, 1], [10, 1], [19.99, 1], [20, 10], [199.99, 10], [200, 100], [1999.99, 100], [2000, 1000], [19999.99, 1000], [20000, 10000],
  ];
  for (const [bankroll, bet] of cases) assert.equal(tierFor($(bankroll)).tierBet, $(bet), 'bankroll ' + bankroll);
});

test('next tier thresholds', () => {
  assert.equal(tierFor($(10)).nextThreshold, $(20));
  assert.equal(tierFor($(25)).nextThreshold, $(200));
  assert.equal(tierFor($(250)).nextThreshold, $(2000));
});

test('bet never exceeds the bankroll and is 0 when empty', () => {
  assert.equal(tierFor($(0.4)).bet, $(0.4));
  assert.equal(tierFor(0).bet, 0);
  assert.equal(tierFor(-5).bet, 0);
});

test('tier drops when the bankroll falls', () => {
  assert.equal(tierFor($(210)).tierBet, $(100));
  assert.equal(tierFor($(190)).tierBet, $(10));
});
