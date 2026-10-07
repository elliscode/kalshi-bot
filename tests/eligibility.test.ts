import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ineligibleReason } from '../src/strategy/eligibility.ts';
import { market, testConfig } from './helpers.ts';

const cfg = testConfig();
const ctx = {
  minClose: new Date(Date.now() + 3600000),
  maxClose: new Date(Date.now() + 24 * 3600000),
  feeSchedule: { feeType: 'quadratic', multiplier: 1 },
  rules: cfg.eligibility,
};

test('a normal market is eligible', () => {
  assert.equal(ineligibleReason(market(), ctx), null);
});

test('ineligibility reasons', () => {
  assert.equal(ineligibleReason(market({ status: 'closed' }), ctx), 'status closed');
  assert.equal(ineligibleReason(market({ yes_bid_dollars: '0.0000' }), ctx), 'no two-sided quote');
  assert.equal(ineligibleReason(market({ yes_bid_dollars: '0.1000', yes_ask_dollars: '0.3000' }), ctx), 'spread too wide');
  assert.equal(ineligibleReason(market({ yes_bid_dollars: '0.0100', yes_ask_dollars: '0.0200' }), ctx), 'price too close to 0');
  assert.equal(ineligibleReason(market({ yes_bid_dollars: '0.9700', yes_ask_dollars: '0.9800' }), ctx), 'price too close to 100');
  assert.equal(ineligibleReason(market({ volume_24h_fp: '0.00' }), ctx), 'too little 24h volume');
  assert.equal(ineligibleReason(market({ close_time: new Date(Date.now() + 48 * 3600000).toISOString() }), ctx), 'closes too late');
  assert.equal(ineligibleReason(market({ close_time: new Date(Date.now() + 60000).toISOString() }), ctx), 'closes too soon');
  assert.equal(ineligibleReason(market(), { ...ctx, feeSchedule: { feeType: 'mystery', multiplier: 1 } }), 'unknown fee schedule');
});

test('20–80% price band', () => {
  assert.equal(ineligibleReason(market({ yes_bid_dollars: '0.1800', yes_ask_dollars: '0.2000' }), ctx), null);
  assert.equal(ineligibleReason(market({ yes_bid_dollars: '0.1700', yes_ask_dollars: '0.1900' }), ctx), 'price too close to 0');
  assert.equal(ineligibleReason(market({ yes_bid_dollars: '0.7800', yes_ask_dollars: '0.8000' }), ctx), null);
  assert.equal(ineligibleReason(market({ yes_bid_dollars: '0.7900', yes_ask_dollars: '0.8100' }), ctx), 'price too close to 100');
});
