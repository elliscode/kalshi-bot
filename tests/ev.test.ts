import assert from 'node:assert/strict';
import { test } from 'node:test';
import { askLevels, bestPosition, fillWithinBudget, positionFromFills, scoreAtQuote } from '../src/strategy/ev.ts';
import { market } from './helpers.ts';

const STD = { feeType: 'quadratic', multiplier: 1 };

test('contract count respects budget including fees', () => {
  // $1 budget at $0.30: 3 contracts cost 0.90 + fee ceil(0.07*3*0.21=0.0441)=0.05 -> 0.95 fits; 4 would not.
  const p = scoreAtQuote('YES', 3000, 100, 0.5, 10000, STD)!;
  assert.equal(p.contracts, 3);
  assert.equal(p.cost, 9000);
  assert.equal(p.fee, 500);
  assert.ok(p.cost + p.fee <= 10000);
});

test('YES expected value after fees', () => {
  const p = scoreAtQuote('YES', 3000, 100, 0.5, 10000, STD)!;
  // 3 x 0.5 x $1 - 0.90 - 0.05 = 0.55
  assert.equal(p.ev, 5500);
  assert.equal(p.payout, 30000);
});

test('NO expected value uses 1 - p', () => {
  const p = scoreAtQuote('NO', 6000, 100, 0.2, 10000, STD)!;
  // 1 contract: 0.60 + fee ceil(0.07*0.24=0.0168)=0.02 -> 0.62. EV = 0.8 - 0.62 = 0.18
  assert.equal(p.contracts, 1);
  assert.equal(p.ev, 1800);
});

test('size at the quote caps contracts', () => {
  const p = scoreAtQuote('YES', 1000, 2, 0.5, 10000, STD)!;
  assert.equal(p.contracts, 2);
});

test('unaffordable or missing quotes give no position', () => {
  assert.equal(scoreAtQuote('YES', 9900, 100, 0.99, 500, STD), null);
  assert.equal(scoreAtQuote('YES', null, 100, 0.5, 10000, STD), null);
});

test('best direction picks NO when the model thinks YES is overpriced', () => {
  const m = market({ yes_bid_dollars: '0.6000', yes_ask_dollars: '0.6200', no_ask_dollars: '0.4000' });
  const p = bestPosition(m, 0.3, 10000, STD)!;
  assert.equal(p.direction, 'NO');
  assert.ok(p.ev > 0);
});

test('order book walk: YES asks come from NO bids', () => {
  const levels = askLevels('YES', { yesBids: [], noBids: [{ price: 7000, size: 1 }, { price: 6900, size: 5 }], raw: {} });
  assert.deepEqual(levels, [{ price: 3000, size: 1 }, { price: 3100, size: 5 }]);
  const fills = fillWithinBudget(levels, 10000, STD);
  assert.deepEqual(fills, [{ price: 3000, contracts: 1 }, { price: 3100, contracts: 2 }]);
  const pos = positionFromFills('YES', fills, 0.5, STD)!;
  assert.equal(pos.cost, 9200);
  assert.ok(pos.cost + pos.fee <= 10000);
});
