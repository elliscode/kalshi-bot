import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { LiveExecutionService } from '../src/execution/LiveExecutionService.ts';
import { PaperExecutionService } from '../src/execution/PaperExecutionService.ts';
import { runDaily } from '../src/jobs/dailyRun.ts';
import { runReconcile } from '../src/jobs/reconcileJob.ts';
import { runResolve } from '../src/jobs/resolveJob.ts';
import { loadSigner, signerFromPem, signingMessage } from '../src/kalshi/auth.ts';
import {
  OrderOutcomeUnknownError, OrderRejectedError,
  type Fill, type KalshiTradingClient, type OrderRequest, type OrderResult, type Position, type Settlement,
} from '../src/kalshi/TradingClient.ts';
import { pauseState, pauseTrading } from '../src/live/killSwitch.ts';
import { assertModeAllowed, type ModeEnv } from '../src/live/mode.ts';
import { FakeModel } from '../src/models/providers/fake.ts';
import { currentBalance, ensureExperiment, postTransaction } from '../src/paper/bankroll.ts';
import { openTrades } from '../src/paper/trades.ts';
import { FakeIngestor, FakeKalshi, article, decision, rawMarket, testConfig, testDb } from './helpers.ts';

// --- fake Kalshi account ----------------------------------------------------------------------

class FakeTrading implements KalshiTradingClient {
  readonly environment = 'demo' as const;
  balance = 1_000_000; // $100
  positions: Position[] = [];
  settlements: Settlement[] = [];
  orders: OrderRequest[] = [];
  fills = new Map<string, Fill[]>(); // by order id
  tickerFills: Fill[] = []; // returned for ticker lookups (unknown-outcome reconciliation)
  // Default: fills everything at the limit price with a 1-cent-per-contract fee.
  respond: (o: OrderRequest) => OrderResult = (o) => this.fillAll(o, o.count);

  fillAll(o: OrderRequest, count: number, outcomeSide?: 'yes' | 'no'): OrderResult {
    const id = 'ord-' + (this.orders.length - 1);
    if (count > 0) {
      this.fills.set(id, [{
        fillId: 'f-' + id, orderId: id, ticker: o.ticker, outcomeSide: outcomeSide ?? (o.side === 'bid' ? 'yes' : 'no'), count,
        yesPrice: o.yesPrice, noPrice: 10000 - o.yesPrice, fee: 100 * count, createdTime: new Date().toISOString(),
      }]);
    }
    return { orderId: id, fillCount: count, remainingCount: o.count - count, averageFillPrice: o.yesPrice, averageFeePaid: 100, raw: {} };
  }

  shards: Map<number, number> | null = null; // null: all cash on shard 0
  async getBalance() { return this.balance; }
  async getShardBalances() { return this.shards ?? new Map([[0, this.balance]]); }
  async createOrder(o: OrderRequest) {
    this.orders.push(o);
    return this.respond(o);
  }
  async getFills(q: { orderId?: string; ticker?: string }) {
    if (q.orderId) return this.fills.get(q.orderId) ?? [];
    return this.tickerFills.filter((f) => f.ticker === q.ticker);
  }
  async getPositions() { return this.positions; }
  async getSettlements(q: { ticker?: string }) { return this.settlements.filter((s) => !q.ticker || s.ticker === q.ticker); }
}

function liveSetup(over: unknown = {}) {
  const cfg = testConfig({ mode: 'LIVE', ...(over as object) });
  const db = testDb();
  ensureExperiment(db, cfg);
  const k = new FakeTrading();
  const exec = new LiveExecutionService(db, k, { retryDelayMs: 0, fillLookupRetries: 1 });
  return { cfg, db, k, exec };
}

const liveOrders = (db: ReturnType<typeof testDb>) =>
  db.prepare('SELECT status, book_side, limit_yes_price FROM live_orders ORDER BY id').all() as { status: string; book_side: string; limit_yes_price: number }[];

// --- signing ------------------------------------------------------------------------------------

test('Ed25519 and RSA-PSS signatures verify with the public key', () => {
  const msg = signingMessage('1700000000000', 'get', 'https://x.test/trade-api/v2/portfolio/balance?limit=5');
  assert.equal(msg, '1700000000000GET/trade-api/v2/portfolio/balance');
  const ed = crypto.generateKeyPairSync('ed25519');
  const edSigner = signerFromPem('k1', ed.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  assert.equal(edSigner.keyType, 'ed25519');
  assert.ok(crypto.verify(null, Buffer.from(msg), ed.publicKey, Buffer.from(edSigner.sign(msg), 'base64')));
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaSigner = signerFromPem('k2', rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString());
  assert.equal(rsaSigner.keyType, 'rsa');
  assert.ok(crypto.verify('sha256', Buffer.from(msg), {
    key: rsa.publicKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  }, Buffer.from(rsaSigner.sign(msg), 'base64')));
});

test('a key file readable by other users is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-key-'));
  const file = path.join(dir, 'k.pem');
  fs.writeFileSync(file, crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  assert.throws(() => loadSigner('k', file), /chmod 600/);
  fs.chmodSync(file, 0o600);
  assert.equal(loadSigner('k', file).keyType, 'ed25519');
  fs.rmSync(dir, { recursive: true });
});

// --- startup locks ---------------------------------------------------------------------------------

const allOn: ModeEnv = { liveTradingEnabled: true, productionConfirmed: false, kalshiKeyId: 'id', kalshiPrivateKeyPath: '/k.pem' };

test('LIVE refuses to start without every lock', () => {
  const cfg = testConfig({ mode: 'LIVE' });
  const db = testDb();
  assert.doesNotThrow(() => assertModeAllowed(cfg, db, allOn));
  assert.throws(() => assertModeAllowed(cfg, db, { ...allOn, liveTradingEnabled: false }), /KALSHI_LIVE_TRADING/);
  assert.throws(() => assertModeAllowed(cfg, db, { ...allOn, kalshiKeyId: undefined }), /KALSHI_API_KEY_ID/);
  const prod = testConfig({ mode: 'LIVE', kalshi: { environment: 'production' } });
  assert.throws(() => assertModeAllowed(prod, db, allOn), /KALSHI_PRODUCTION/);
  assert.doesNotThrow(() => assertModeAllowed(prod, db, { ...allOn, productionConfirmed: true }));
});

test('PAPER and LIVE never share a database, nor demo and production', () => {
  const paperDb = testDb();
  ensureExperiment(paperDb, testConfig());
  assert.throws(() => assertModeAllowed(testConfig({ mode: 'LIVE' }), paperDb, allOn), /PAPER experiment/);
  const liveDb = testDb();
  ensureExperiment(liveDb, testConfig({ mode: 'LIVE' }));
  assert.throws(() => assertModeAllowed(testConfig(), liveDb, allOn), /LIVE experiment/);
  const prod = testConfig({ mode: 'LIVE', kalshi: { environment: 'production' } });
  assert.throws(() => assertModeAllowed(prod, liveDb, { ...allOn, productionConfirmed: true }), /demo/);
});

test('paper dry runs in a database block LIVE', async () => {
  const db = testDb();
  const fake = new FakeModel();
  await runDaily({
    db, cfg: testConfig(), kalshi: new FakeKalshi([rawMarket()]), ingestor: new FakeIngestor([article(1)]),
    newsModel: fake, predictionModel: fake, executor: new PaperExecutionService(db), fetchPages: false, echo: false, dryRun: true,
  });
  assert.throws(() => assertModeAllowed(testConfig({ mode: 'LIVE' }), db, allOn), /PAPER runs/);
});

// --- live execution -----------------------------------------------------------------------------------

test('YES: bid at the limit price, records the actual fill and fees', async () => {
  const { db, k, exec } = liveSetup();
  const r = await exec.open(decision({ limitPrice: 3000 }));
  assert.ok(r.tradeId);
  assert.deepEqual({ side: k.orders[0].side, yesPrice: k.orders[0].yesPrice, count: k.orders[0].count }, { side: 'bid', yesPrice: 3000, count: 3 });
  const t = openTrades(db)[0];
  assert.equal(t.mode, 'LIVE');
  assert.equal(t.cost, 9000);
  assert.equal(t.estimated_fees, 300); // actual: 1 cent x 3
  assert.equal(t.modelled_fees, 500); // what the strategy expected
  assert.equal(t.kalshi_order_id, 'ord-0');
  assert.equal(currentBalance(db), 100000 - 9300);
  assert.equal(liveOrders(db)[0].status, 'filled');
});

test('NO: sent as an ask at 1 - NO price, priced from the NO side of the fill', async () => {
  const { db, k, exec } = liveSetup();
  await exec.open(decision({ direction: 'NO', contracts: 1, contractPrice: 6000, limitPrice: 6000, cost: 6000, estimatedFees: 200 }));
  assert.equal(k.orders[0].side, 'ask');
  assert.equal(k.orders[0].yesPrice, 4000);
  const t = openTrades(db)[0];
  assert.equal(t.direction, 'NO');
  assert.equal(t.contract_price, 6000);
  assert.equal(t.cost, 6000);
});

test('partial fill books only what filled', async () => {
  const { db, k, exec } = liveSetup();
  k.respond = (o) => k.fillAll(o, 1);
  await exec.open(decision());
  assert.equal(openTrades(db)[0].contracts, 1);
  assert.equal(liveOrders(db)[0].status, 'partial');
});

test('no fill means no trade, and the next candidate may be tried', async () => {
  const { db, k, exec } = liveSetup();
  k.respond = (o) => k.fillAll(o, 0);
  const r = await exec.open(decision());
  assert.equal(r.tradeId, null);
  assert.ok(r.tradeId === null && r.tryNext);
  assert.equal(openTrades(db).length, 0);
  assert.equal(currentBalance(db), 100000);
  assert.equal(liveOrders(db)[0].status, 'unfilled');
});

test('a rejected order is not retried and records no trade', async () => {
  const { db, k, exec } = liveSetup();
  k.respond = () => { throw new OrderRejectedError(400, 'invalid price'); };
  const r = await exec.open(decision());
  assert.equal(r.tradeId, null);
  assert.equal(k.orders.length, 1);
  assert.equal(liveOrders(db)[0].status, 'rejected');
});

test('unknown outcome: fills found are recorded; none found pauses trading', async () => {
  const a = liveSetup();
  a.k.respond = (o) => {
    a.k.tickerFills = [{ fillId: 'x', orderId: 'ord-x', ticker: o.ticker, outcomeSide: 'yes', count: 3, yesPrice: 3000, noPrice: 7000, fee: 300, createdTime: '' }];
    throw new OrderOutcomeUnknownError('timeout');
  };
  const r1 = await a.exec.open(decision());
  assert.ok(r1.tradeId);
  assert.equal(a.k.orders.length, 1); // never re-sent
  assert.equal(liveOrders(a.db)[0].status, 'reconciled');

  const b = liveSetup();
  b.k.respond = () => { throw new OrderOutcomeUnknownError('timeout'); };
  const r2 = await b.exec.open(decision());
  assert.equal(r2.tradeId, null);
  assert.equal(pauseState(b.db).paused, true);
  assert.equal(liveOrders(b.db)[0].status, 'unknown');
});

test('fills on the wrong side pause trading', async () => {
  const { db, k, exec } = liveSetup();
  k.respond = (o) => k.fillAll(o, o.count, 'no');
  const r = await exec.open(decision());
  assert.equal(r.tradeId, null);
  assert.match(pauseState(db).reason!, /filled as no/);
});

test('tier backstop: sized from the experiment ledger, not the Kalshi account', async () => {
  const { db, k, exec } = liveSetup();
  k.balance = 5_000_000; // $500 in the account doesn't raise the $1 tier of a $10 experiment
  await assert.rejects(exec.open(decision({ cost: 18000, estimatedFees: 500, contracts: 6 })), /exceeds the tier bet/);
  postTransaction(db, { kind: 'payout', amount: 150000 }); // ledger now $25 -> $10 tier
  const r = await exec.open(decision({ cost: 90000, estimatedFees: 500, contracts: 30 }));
  assert.ok(r.tradeId);
});

test('refuses when the Kalshi account cannot cover the order, or already holds the market', async () => {
  const a = liveSetup();
  a.k.balance = 5000;
  const r1 = await a.exec.open(decision());
  assert.ok(r1.tradeId === null && /below the order/.test(r1.reason));
  assert.equal(a.k.orders.length, 0);
  const b = liveSetup();
  b.k.positions = [{ ticker: 'KXTEST-1', position: 2, exposure: 6000 }];
  const r2 = await b.exec.open(decision());
  assert.ok(r2.tradeId === null && r2.tryNext);
});

test('kill switch blocks orders', async () => {
  const { db, k, exec } = liveSetup();
  pauseTrading(db, 'testing');
  const r = await exec.open(decision());
  assert.ok(r.tradeId === null && /paused/.test(r.reason));
  assert.equal(k.orders.length, 0);
});

// --- settlement and reconciliation --------------------------------------------------------------------

test('live settlement books Kalshi revenue and fees', async () => {
  const { cfg, db, k, exec } = liveSetup();
  await exec.open(decision());
  k.settlements = [{ ticker: 'KXTEST-1', marketResult: 'yes', revenue: 30000, fee: 0, value: 10000, settledTime: '' }];
  const s = await runResolve(db, cfg, new FakeKalshi([rawMarket()]), { trading: k, log: () => {} });
  assert.match(s.tradesSettled[0], /won/);
  assert.equal(currentBalance(db), 100000 - 9300 + 30000);
  assert.equal(openTrades(db).length, 0);
});

test('reconciliation: matching books pass; extra account cash is fine', async () => {
  const { db, k, exec } = liveSetup();
  await exec.open(decision());
  k.positions = [{ ticker: 'KXTEST-1', position: 3, exposure: 9000 }];
  const r = await runReconcile(db, k, () => {});
  assert.equal(r.ok, true);
  assert.equal(pauseState(db).paused, false);
});

test('reconciliation mismatches pause trading', async () => {
  const cases: [string, (k: FakeTrading) => void][] = [
    ['missing position', (k) => { k.positions = []; }],
    ['wrong size', (k) => { k.positions = [{ ticker: 'KXTEST-1', position: -3, exposure: 0 }]; }],
    ['unknown position', (k) => { k.positions = [{ ticker: 'KXTEST-1', position: 3, exposure: 0 }, { ticker: 'OTHER', position: 1, exposure: 0 }]; }],
    ['cash short', (k) => { k.positions = [{ ticker: 'KXTEST-1', position: 3, exposure: 0 }]; k.balance = 1000; }],
  ];
  for (const [name, mutate] of cases) {
    const { db, k, exec } = liveSetup();
    await exec.open(decision());
    mutate(k);
    const r = await runReconcile(db, k, () => {});
    assert.equal(r.ok, false, name);
    assert.equal(pauseState(db).paused, true, name);
  }
});

test('a settled market missing from positions is not a mismatch', async () => {
  const { db, k, exec } = liveSetup();
  await exec.open(decision());
  k.positions = [];
  k.settlements = [{ ticker: 'KXTEST-1', marketResult: 'no', revenue: 0, fee: 0, value: 0, settledTime: '' }];
  assert.equal((await runReconcile(db, k, () => {})).ok, true);
});

// --- the pipeline in LIVE mode -------------------------------------------------------------------------

test('LIVE pipeline places one real order per day; a paused bot still predicts', async () => {
  const { cfg, db, k, exec } = liveSetup();
  const fake = new FakeModel({ predict: () => ({ modelProbability: 0.55, confidence: 0.8 }) });
  const deps = {
    db, cfg, kalshi: new FakeKalshi([rawMarket()]), ingestor: new FakeIngestor([article(1)]),
    newsModel: fake, predictionModel: fake, executor: exec, fetchPages: false, echo: false,
  };
  const r = await runDaily(deps);
  assert.equal(r.decision, 'TRADE');
  assert.equal(k.orders.length, 1);
  assert.equal(openTrades(db)[0].mode, 'LIVE');
  const runMode = db.prepare('SELECT mode FROM strategy_runs WHERE run_id = ?').get(r.runId) as { mode: string };
  assert.equal(runMode.mode, 'LIVE');

  pauseTrading(db, 'testing');
  const t0 = Date.now();
  const r2 = await runDaily({ ...deps, now: () => new Date(t0 + 86400000), kalshi: new FakeKalshi([rawMarket({ ticker: 'KXTEST-2', close_time: new Date(t0 + 30 * 3600000).toISOString() })]) });
  assert.match(r2.decisionReason, /TRADING PAUSED/);
  assert.equal(k.orders.length, 1);
  const preds = db.prepare('SELECT COUNT(*) AS n FROM predictions WHERE run_id = ?').get(r2.runId) as { n: number };
  assert.equal(preds.n, 1);
});

// --- Kalshi shards ----------------------------------------------------------------------------------

test('an order whose shard has too little cash is refused, and the next candidate may be tried', async () => {
  const { k, exec } = liveSetup();
  k.shards = new Map([[0, 1_000_000], [2, 0]]);
  const r = await exec.open(decision({ exchangeIndex: 2 }));
  assert.ok(r.tradeId === null && r.tryNext && /shard 2/.test(r.reason));
  assert.equal(k.orders.length, 0);
  assert.ok((await exec.open(decision({ exchangeIndex: 0 }))).tradeId);
});

test('LIVE pipeline skips markets on unfunded shards; no funded shard means no trade but full predictions', async () => {
  const markets = () => new FakeKalshi([rawMarket({ exchange_index: 2 }), rawMarket({ ticker: 'KXTEST-2', exchange_index: 0 })]);
  const fake = new FakeModel({ predict: () => ({ modelProbability: 0.55, confidence: 0.8 }) });
  const base = { kalshi: markets(), ingestor: new FakeIngestor([article(1)]), newsModel: fake, predictionModel: fake, fetchPages: false, echo: false };

  const a = liveSetup();
  a.k.shards = new Map([[0, 1_000_000], [2, 0]]);
  const r = await runDaily({ ...base, db: a.db, cfg: a.cfg, executor: a.exec });
  assert.equal(r.decision, 'TRADE');
  assert.deepEqual(a.k.orders.map((o) => o.ticker), ['KXTEST-2']); // KXTEST-1 ranks first but its shard is empty

  const b = liveSetup();
  b.k.shards = new Map([[0, 50], [2, 50]]);
  const r2 = await runDaily({ ...base, kalshi: markets(), db: b.db, cfg: b.cfg, executor: b.exec });
  assert.equal(r2.decision, 'NO TRADE');
  assert.match(r2.decisionReason, /not enough Kalshi cash.*shard 0.*shard 2/);
  assert.equal(b.k.orders.length, 0);
  const preds = b.db.prepare('SELECT COUNT(*) AS n FROM predictions WHERE run_id = ?').get(r2.runId) as { n: number };
  assert.equal(preds.n, 2);
});
