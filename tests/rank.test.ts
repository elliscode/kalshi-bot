import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareCandidates, disqualification, edgePoints } from '../src/strategy/rank.ts';

const c = (ticker: string, ev: number, evPerDollar: number, edgePts = 10) =>
  ({ ticker, direction: 'YES' as const, edgePts, confidence: 0.8, ev, evPerDollar });

test('ranks by EV in dollars, not EV per dollar', () => {
  // A size-limited 3-contract position: tiny EV, huge EV per dollar. It should rank below the bigger EV.
  const tiny = c('TINY', 2000, 2.85);
  const big = c('BIG', 17400, 1.74);
  assert.deepEqual([tiny, big].sort(compareCandidates).map((x) => x.ticker), ['BIG', 'TINY']);
});

test('ties broken by absolute edge', () => {
  assert.deepEqual([c('A', 1000, 0.1, 5), c('B', 1000, 0.1, -12)].sort(compareCandidates).map((x) => x.ticker), ['B', 'A']);
});

test('an exact 5-point edge counts as 5 despite float error', () => {
  const edge = edgePoints(0.38, 0.33);
  assert.equal(edge, 5);
  assert.equal(disqualification({ ...c('WTI', 400, 0.0556, edge), confidence: 0.92 }, { minEvPerDollar: 0.05, minEdgePts: 5, minConfidence: 0.25 }), null);
  assert.equal(edgePoints(0.27, 0.30), -3);
});
