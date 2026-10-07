import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runDaily, type DailyRunDeps } from '../src/jobs/dailyRun.ts';
import { runResolve } from '../src/jobs/resolveJob.ts';
import { FakeModel, type FakeOptions } from '../src/models/providers/fake.ts';
import { currentBalance, ensureExperiment, postTransaction } from '../src/paper/bankroll.ts';
import { PaperExecutionService } from '../src/execution/PaperExecutionService.ts';
import { openTrades } from '../src/paper/trades.ts';

const openTrade = (db: DailyRunDeps['db']) => openTrades(db)[0] ?? null;
import { FakeIngestor, FakeKalshi, article, rawMarket, testConfig, testDb } from './helpers.ts';

function deps(kalshi: FakeKalshi, model: FakeOptions = {}, over: Partial<DailyRunDeps> = {}): DailyRunDeps {
  const db = testDb();
  const fake = new FakeModel(model);
  return {
    db, cfg: testConfig(), kalshi, ingestor: new FakeIngestor([article(1), article(2)]), newsModel: fake, predictionModel: fake,
    executor: new PaperExecutionService(db), fetchPages: false, echo: false, ...over,
  };
}

// Market at 31% (bid 30 / ask 32); the model says 55% unless told otherwise.
const edge = (p = 0.55, confidence = 0.8) => ({ predict: () => ({ modelProbability: p, confidence }) });

test('a market with a large edge produces exactly one paper trade', async () => {
  const k = new FakeKalshi([rawMarket(), rawMarket({ ticker: 'KXTEST-2' })]);
  const d = deps(k, edge());
  const r = await runDaily(d);
  assert.equal(r.status, 'ok');
  assert.equal(r.decision, 'TRADE');
  const t = openTrade(d.db)!;
  assert.equal(t.direction, 'YES');
  assert.equal(t.contracts, 2); // $1 budget at $0.32 + fees
  assert.equal(t.market_probability, 0.31);
  assert.equal(t.model_probability, 0.55);
  assert.equal(currentBalance(d.db), 100000 - t.cost - t.estimated_fees);
  const cands = d.db.prepare('SELECT COUNT(*) AS n FROM candidates WHERE run_id = ?').get(r.runId) as { n: number };
  assert.equal(cands.n, 2); // every candidate is stored, not just the chosen one
});

test('no edge means NO TRADE', async () => {
  const d = deps(new FakeKalshi([rawMarket()]), edge(0.32));
  const r = await runDaily(d);
  assert.equal(r.decision, 'NO TRADE');
  assert.match(r.decisionReason, /no market has sufficient edge/);
  assert.equal(openTrade(d.db), null);
});

test('YES overpriced -> NO position', async () => {
  const d = deps(new FakeKalshi([rawMarket()]), edge(0.05));
  await runDaily(d);
  assert.equal(openTrade(d.db)!.direction, 'NO');
});

test('low confidence does not trade', async () => {
  const d = deps(new FakeKalshi([rawMarket()]), edge(0.55, 0.2));
  assert.equal((await runDaily(d)).decision, 'NO TRADE');
});

test('model failure is a DATA/ANALYSIS FAILURE with no trade', async () => {
  const d = deps(new FakeKalshi([rawMarket()]), { failPredictions: true });
  const r = await runDaily(d);
  assert.equal(r.status, 'failed');
  assert.match(r.decisionReason, /DATA\/ANALYSIS FAILURE/);
  assert.equal(openTrade(d.db), null);
  assert.equal(currentBalance(d.db), 100000);
});

test('all feeds down is a DATA/ANALYSIS FAILURE', async () => {
  const ingestor = new FakeIngestor([]);
  ingestor.fail = true;
  const d = deps(new FakeKalshi([rawMarket()]), edge(), { ingestor });
  assert.equal((await runDaily(d)).status, 'failed');
});

test('sports markets are excluded', async () => {
  const k = new FakeKalshi([rawMarket({ event_ticker: 'KXGAME' })]);
  k.events.set('KXGAME', { category: 'Sports', series: 'KXGAMES' });
  const d = deps(k, edge());
  const r = await runDaily(d);
  assert.equal(r.decision, 'NO TRADE');
  const n = d.db.prepare('SELECT COUNT(*) AS n FROM predictions').get() as { n: number };
  assert.equal(n.n, 0);
});

test('at most one new trade per day, but predictions are still stored', async () => {
  const k = new FakeKalshi([rawMarket(), rawMarket({ ticker: 'KXTEST-2' })]);
  const d = deps(k, edge());
  await runDaily(d);
  const r2 = await runDaily(d);
  assert.match(r2.decisionReason, /ALREADY TRADED TODAY/);
  assert.equal(openTrades(d.db).length, 1);
  const n = d.db.prepare('SELECT COUNT(*) AS n FROM predictions').get() as { n: number };
  assert.equal(n.n, 4);
});

test('next day trades again while the earlier position is still open, in a different market', async () => {
  const k = new FakeKalshi([rawMarket(), rawMarket({ ticker: 'KXTEST-2' })]);
  const d = deps(k, edge());
  const t0 = Date.now();
  const first = await runDaily({ ...d, now: () => new Date(t0) });
  // Day 2's markets close 6h after day 2's clock.
  const close = new Date(t0 + 30 * 3600000).toISOString();
  k.markets = k.markets.map((m) => ({ ...m, close_time: close }));
  const second = await runDaily({ ...d, now: () => new Date(t0 + 86400000) });
  assert.equal(second.decision, 'TRADE');
  const tickers = openTrades(d.db).map((t) => t.ticker).sort();
  assert.deepEqual(tickers, ['KXTEST-1', 'KXTEST-2']);
  assert.notEqual(first.tradeId, second.tradeId);
});

test('edge that vanishes in the order book means no trade', async () => {
  const k = new FakeKalshi([rawMarket()]);
  k.orderbooks.set('KXTEST-1', { yesBids: [], noBids: [{ price: 4000, size: 100 }], raw: {} }); // real ask is 0.60
  const d = deps(k, edge());
  const r = await runDaily(d);
  assert.match(r.decisionReason, /edge disappeared/);
});

test('dry run decides but records no trade and does not start the experiment', async () => {
  const d = deps(new FakeKalshi([rawMarket()]), edge(), { dryRun: true });
  const r = await runDaily(d);
  assert.match(r.decisionReason, /DRY RUN — would trade YES KXTEST-1/);
  assert.equal(openTrade(d.db), null);
  assert.equal((d.db.prepare('SELECT COUNT(*) AS n FROM experiment').get() as { n: number }).n, 0);
  assert.equal((d.db.prepare('SELECT COUNT(*) AS n FROM bankroll_transactions').get() as { n: number }).n, 0);
});

test('resolve job settles the trade and records results for calibration', async () => {
  const k = new FakeKalshi([rawMarket(), rawMarket({ ticker: 'KXTEST-2' })]);
  const d = deps(k, edge());
  await runDaily(d);
  // Both markets close and settle.
  d.db.prepare("UPDATE markets SET close_time = '2000-01-01T00:00:00Z'").run();
  k.results.set('KXTEST-1', { status: 'finalized', result: 'yes', settlement_value_dollars: '1.0000' });
  k.results.set('KXTEST-2', { status: 'finalized', result: 'no', settlement_value_dollars: '0.0000' });
  const s = await runResolve(d.db, d.cfg, k, { log: () => {} });
  assert.equal(s.resultsRecorded, 2);
  assert.match(s.tradesSettled.join(), /won/);
  assert.equal(openTrade(d.db), null);
  assert.ok(currentBalance(d.db) > 100000);
});

test('no end date: still trading on day 45', async () => {
  const k = new FakeKalshi([rawMarket()]);
  const d = deps(k, edge());
  const t0 = Date.now();
  await runDaily({ ...d, now: () => new Date(t0) });
  const later = t0 + 44 * 86400000;
  k.markets = [rawMarket({ ticker: 'KXTEST-9', close_time: new Date(later + 6 * 3600000).toISOString() })];
  const r = await runDaily({ ...d, now: () => new Date(later) });
  assert.equal(r.status, 'ok');
  assert.equal(r.decision, 'TRADE');
  assert.equal((d.db.prepare('SELECT stopped_at FROM experiment').get() as { stopped_at: string | null }).stopped_at, null);
});

test('out of money: news, predictions and ranking still run, but no trade', async () => {
  const d = deps(new FakeKalshi([rawMarket()]), edge());
  ensureExperiment(d.db, d.cfg);
  postTransaction(d.db, { kind: 'stake', amount: -95000 }); // $10 -> $0.50, nothing open
  const r = await runDaily(d);
  assert.equal(r.status, 'ok');
  assert.equal(r.decision, 'NO TRADE');
  assert.match(r.decisionReason, /NOT TRADING/);
  const preds = d.db.prepare('SELECT COUNT(*) AS n FROM predictions WHERE run_id = ?').get(r.runId) as { n: number };
  assert.equal(preds.n, 1);
  // The next day still runs the whole pipeline.
  const r2 = await runDaily({ ...d, now: () => new Date(Date.now() + 86400000) });
  assert.equal(r2.status, 'ok');
  assert.match(r2.decisionReason, /NOT TRADING/);
});
