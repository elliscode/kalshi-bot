import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ensureExperiment, currentBalance } from '../src/paper/bankroll.ts';
import { PaperExecutionService } from '../src/execution/PaperExecutionService.ts';
import { settleTrade } from '../src/paper/resolution.ts';
import { openTrades } from '../src/paper/trades.ts';

const openTrade = (db: ReturnType<typeof testDb>) => openTrades(db)[0] ?? null;
import { normalizeResult } from '../src/kalshi/PublicKalshiClient.ts';
import { decision, rawMarket, testConfig, testDb } from './helpers.ts';


function setup() {
  const db = testDb();
  ensureExperiment(db, testConfig());
  return db;
}

test('experiment starts with $10 of fake money', () => {
  assert.equal(currentBalance(setup()), 100000);
});

test('opening a trade debits stake and fee; several positions may be open, but not two in one market', () => {
  const db = setup();
  const exec = new PaperExecutionService(db);
  exec.record(decision());
  assert.equal(currentBalance(db), 100000 - 9500);
  assert.throws(() => exec.record(decision()), /already open/);
  exec.record(decision({ ticker: 'KXTEST-2' }));
  assert.equal(openTrades(db).length, 2);
});

test('$0 cash does not stop the experiment while a position can still pay out', () => {
  const db = setup();
  const exec = new PaperExecutionService(db);
  exec.record(decision({ cost: 50000, estimatedFees: 0 }));
  exec.record(decision({ ticker: 'KXTEST-2', cost: 50000, estimatedFees: 0 }));
  const [a] = openTrades(db);
  settleTrade(db, a, normalizeResult(rawMarket({ status: 'finalized', result: 'no', settlement_value_dollars: '0.0000' })));
  const exp = db.prepare('SELECT stopped_at FROM experiment').get() as { stopped_at: string | null };
  assert.equal(exp.stopped_at, null);
});

test('trade decision fields are immutable, resolution fields are not', () => {
  const db = setup();
  const id = new PaperExecutionService(db).record(decision());
  assert.throws(() => db.prepare('UPDATE paper_trades SET model_probability = 0.9 WHERE id = ?').run(id), /immutable/);
  assert.throws(() => db.prepare('UPDATE paper_trades SET reasoning = ? WHERE id = ?').run('x', id), /immutable/);
  assert.throws(() => db.prepare('DELETE FROM paper_trades WHERE id = ?').run(id), /cannot be deleted/);
  db.prepare("UPDATE paper_trades SET stale = 1 WHERE id = ?").run(id);
});

test('summaries, predictions and ledger entries are append-only', () => {
  const db = setup();
  assert.throws(() => db.prepare('UPDATE bankroll_transactions SET amount = 1').run(), /append-only/);
  db.prepare(`INSERT INTO predictions (run_id, ticker, event_ticker, market_probability, model_probability, confidence, reasoning,
    relevant_article_ids, provider, model, prompt_version, created_at) VALUES ('r', 't', 'e', 0.5, 0.5, 0.5, 'x', '[]', 'p', 'm', 'v', 'now')`).run();
  assert.throws(() => db.prepare('UPDATE predictions SET model_probability = 0.9').run(), /append-only/);
});

test('settlement: YES win pays $1 per contract', () => {
  const db = setup();
  new PaperExecutionService(db).record(decision());
  const s = settleTrade(db, openTrade(db)!, normalizeResult(rawMarket({ status: 'finalized', result: 'yes', settlement_value_dollars: '1.0000' })));
  assert.equal(s.kind, 'settled');
  assert.equal(currentBalance(db), 100000 - 9500 + 30000);
  const t = db.prepare('SELECT * FROM paper_trades').get() as { status: string; actual_pnl: number; model_probability: number };
  assert.equal(t.status, 'won');
  assert.equal(t.actual_pnl, 20500);
  assert.equal(t.model_probability, 0.5);
});

test('settlement: NO loses when YES wins', () => {
  const db = setup();
  new PaperExecutionService(db).record(decision({ direction: 'NO' }));
  settleTrade(db, openTrade(db)!, normalizeResult(rawMarket({ status: 'finalized', result: 'yes', settlement_value_dollars: '1.0000' })));
  assert.equal(currentBalance(db), 100000 - 9500);
  assert.equal(openTrade(db), null);
});

test('settlement: void refunds; unsettled stays open', () => {
  const db = setup();
  new PaperExecutionService(db).record(decision());
  assert.equal(settleTrade(db, openTrade(db)!, normalizeResult(rawMarket({ status: 'active' }))).kind, 'pending');
  settleTrade(db, openTrade(db)!, normalizeResult(rawMarket({ status: 'finalized', result: 'void' })));
  assert.equal(currentBalance(db), 100000);
});

test('bankroll falling below $1 stops the experiment', () => {
  const db = setup();
  // $10.00 - $9.50 lost = $0.50 left: below the $1 minimum bet.
  new PaperExecutionService(db).record(decision({ cost: 94000, estimatedFees: 1000, contracts: 94, contractPrice: 1000 }));
  settleTrade(db, openTrade(db)!, normalizeResult(rawMarket({ status: 'finalized', result: 'no', settlement_value_dollars: '0.0000' })));
  assert.equal(currentBalance(db), 5000);
  const exp = db.prepare('SELECT stop_reason FROM experiment').get() as { stop_reason: string };
  assert.equal(exp.stop_reason, 'bankroll below $1');
});

test('exactly $1 left keeps going', () => {
  const db = setup();
  new PaperExecutionService(db).record(decision({ cost: 89000, estimatedFees: 1000, contracts: 89, contractPrice: 1000 }));
  settleTrade(db, openTrade(db)!, normalizeResult(rawMarket({ status: 'finalized', result: 'no', settlement_value_dollars: '0.0000' })));
  assert.equal(currentBalance(db), 10000);
  const exp = db.prepare('SELECT stopped_at FROM experiment').get() as { stopped_at: string | null };
  assert.equal(exp.stopped_at, null);
});
