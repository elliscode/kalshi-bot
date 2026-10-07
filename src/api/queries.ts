// Read-only queries behind the dashboard's JSON API. Money stays in ticks; the browser formats it.
import type { Config } from '../config/config.ts';
import type { DB } from '../db/db.ts';
import { isDailyRunInProgress } from '../jobs/dailyRun.ts';
import { dollarsToTicks } from '../money.ts';
import { lastReconcile } from '../jobs/reconcileJob.ts';
import { pauseState } from '../live/killSwitch.ts';
import { modeLabel } from '../live/mode.ts';
import { currentBalance, experimentDay, getExperiment } from '../paper/bankroll.ts';
import { openTrades } from '../paper/trades.ts';
import { tierFor } from '../strategy/sizing.ts';
import { addHours } from '../time.ts';

function latestSnapshot(db: DB, ticker: string) {
  return db.prepare('SELECT * FROM market_snapshots WHERE ticker = ? ORDER BY taken_at DESC, id DESC LIMIT 1').get(ticker) ?? null;
}

export function summary(db: DB, cfg: Config) {
  const exp = getExperiment(db);
  // Before the first real run the experiment hasn't started: show the configured starting bankroll.
  const balance = exp ? currentBalance(db) : dollarsToTicks(cfg.experiment.startingBankrollDollars);
  const tier = tierFor(balance);
  const lastRun = db.prepare(`SELECT run_id, dry_run, started_at, finished_at, status, decision, decision_reason, trade_id,
      counts_json, estimated_cost_usd FROM strategy_runs ORDER BY started_at DESC LIMIT 1`).get() ?? null;
  // The database's own mode wins over config (they must match to run anyway).
  const mode = exp?.mode ?? cfg.mode;
  const label = exp
    ? (exp.mode === 'LIVE' ? (exp.kalshi_environment === 'production' ? 'LIVE · REAL MONEY' : 'LIVE · DEMO') : 'PAPER')
    : modeLabel(cfg);
  return {
    mode,
    modeLabel: label,
    pause: pauseState(db),
    reconcile: mode === 'LIVE' ? lastReconcile(db) : null,
    experiment: exp && {
      ...exp,
      day: experimentDay(exp, new Date(), cfg.timezone),
    },
    startingBankroll: exp?.starting_bankroll ?? dollarsToTicks(cfg.experiment.startingBankrollDollars),
    balance,
    pnl: exp ? balance - exp.starting_bankroll : 0,
    tier,
    positions: openTrades(db).map((t) => ({ ...t, latestSnapshot: latestSnapshot(db, t.ticker) })),
    lastRun,
    runInProgress: isDailyRunInProgress(),
    schedule: cfg.schedule,
    timezone: cfg.timezone,
    models: { summary: cfg.models.summary, prediction: cfg.models.prediction },
  };
}

export function bankrollHistory(db: DB) {
  return {
    transactions: db.prepare('SELECT id, trade_id, kind, amount, balance_after, at, note FROM bankroll_transactions ORDER BY id').all(),
    trades: db.prepare('SELECT id, ticker, direction, opened_at, resolved_at, status, actual_pnl FROM paper_trades ORDER BY id').all(),
  };
}

export function news(db: DB, hours: number) {
  const since = addHours(new Date(), -hours).toISOString();
  return db.prepare(`
    SELECT a.id, a.title, a.url, a.published_at, a.ingested_at, a.body_source, f.name AS source, f.category,
           s.summary, s.provider, s.model, s.prompt_version, s.created_at AS summarized_at
    FROM articles a
    JOIN feeds f ON f.id = a.feed_id
    LEFT JOIN article_summaries s ON s.id = (SELECT MIN(id) FROM article_summaries WHERE article_id = a.id)
    WHERE COALESCE(a.published_at, a.ingested_at) >= ?
    ORDER BY COALESCE(a.published_at, a.ingested_at) DESC`).all(since);
}

export function candidates(db: DB, runId: string | null) {
  const run = (runId
    ? db.prepare('SELECT run_id, started_at, dry_run, decision, decision_reason FROM strategy_runs WHERE run_id = ?').get(runId)
    : db.prepare(`SELECT run_id, started_at, dry_run, decision, decision_reason FROM strategy_runs r
        WHERE EXISTS (SELECT 1 FROM candidates c WHERE c.run_id = r.run_id) ORDER BY started_at DESC LIMIT 1`).get()) as
    { run_id: string } | undefined;
  if (!run) return { run: null, candidates: [], ineligible: [], unanalyzed: [] };
  const rows = db.prepare(`
    SELECT c.*, m.title, m.yes_sub_title, p.reasoning
    FROM candidates c
    LEFT JOIN markets m ON m.ticker = c.ticker
    LEFT JOIN predictions p ON p.id = c.prediction_id
    WHERE c.run_id = ? AND c.prediction_id IS NOT NULL
    ORDER BY c.rank IS NULL, c.rank`).all(run.run_id);
  const ineligible = db.prepare(`SELECT ineligible_reason AS reason, COUNT(*) AS n FROM candidates
    WHERE run_id = ? AND eligible = 0 GROUP BY ineligible_reason ORDER BY n DESC`).all(run.run_id);
  const unanalyzed = db.prepare(`SELECT ineligible_reason AS reason, COUNT(*) AS n FROM candidates
    WHERE run_id = ? AND eligible = 1 AND prediction_id IS NULL GROUP BY ineligible_reason ORDER BY n DESC`).all(run.run_id);
  return { run, candidates: rows, ineligible, unanalyzed };
}

export function marketDetail(db: DB, ticker: string) {
  const market = db.prepare(`SELECT m.*, e.title AS event_title, e.category FROM markets m
    LEFT JOIN kalshi_events e ON e.ticker = m.event_ticker WHERE m.ticker = ?`).get(ticker);
  if (!market) return null;
  const predictions = (db.prepare('SELECT * FROM predictions WHERE ticker = ? ORDER BY id DESC').all(ticker) as
    { relevant_article_ids: string }[]);
  const articleIds = [...new Set(predictions.flatMap((p) => (JSON.parse(p.relevant_article_ids) as string[])
    .map((r) => Number(r.replace(/^a/, ''))).filter(Number.isFinite)))];
  const articles = articleIds.length
    ? db.prepare(`SELECT a.id, a.title, a.url, a.published_at, f.name AS source, s.summary FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        LEFT JOIN article_summaries s ON s.id = (SELECT MIN(id) FROM article_summaries WHERE article_id = a.id)
        WHERE a.id IN (${articleIds.map(() => '?').join(',')})`).all(...articleIds)
    : [];
  return {
    market,
    snapshots: db.prepare(`SELECT taken_at, yes_bid, yes_ask, no_bid, no_ask, last_price, volume_24h FROM market_snapshots
      WHERE ticker = ? ORDER BY taken_at`).all(ticker),
    predictions,
    candidates: db.prepare('SELECT * FROM candidates WHERE ticker = ? AND prediction_id IS NOT NULL ORDER BY id DESC').all(ticker),
    articles,
    result: db.prepare('SELECT * FROM market_results WHERE ticker = ?').get(ticker) ?? null,
    trades: db.prepare('SELECT * FROM paper_trades WHERE ticker = ? ORDER BY id').all(ticker),
  };
}

export function trades(db: DB) {
  return db.prepare('SELECT * FROM paper_trades ORDER BY id DESC').all();
}

export function runs(db: DB, limit: number) {
  return db.prepare(`SELECT run_id, dry_run, started_at, finished_at, status, decision, decision_reason, trade_id, counts_json,
      estimated_cost_usd FROM strategy_runs ORDER BY started_at DESC LIMIT ?`).all(limit);
}

export function run(db: DB, runId: string) {
  return db.prepare('SELECT * FROM strategy_runs WHERE run_id = ?').get(runId) ?? null;
}

// Estimated OpenAI spend from model_runs (each call's cost comes from the token counts and
// models.pricing). Calls without a cost (failed before usage came back, or no pricing entry) are
// counted separately.
export function aiCost(db: DB) {
  const totals = (where = '1 = 1', ...params: unknown[]) => db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS usd, COUNT(*) AS calls,
      COALESCE(SUM(cost_usd IS NULL), 0) AS unpriced FROM model_runs WHERE ` + where).get(...params) as { usd: number; calls: number; unpriced: number };
  const lastRun = db.prepare('SELECT run_id FROM strategy_runs ORDER BY started_at DESC LIMIT 1').get() as { run_id: string } | undefined;
  const runs = db.prepare('SELECT COUNT(DISTINCT run_id) AS n FROM model_runs WHERE run_id IS NOT NULL').get() as { n: number };
  const all = totals();
  return {
    total: all,
    last7Days: totals('created_at >= ?', addHours(new Date(), -24 * 7).toISOString()),
    lastRun: lastRun ? { runId: lastRun.run_id, ...totals('run_id = ?', lastRun.run_id) } : null,
    perRun: runs.n ? all.usd / runs.n : null,
    byRole: db.prepare(`SELECT role, COALESCE(SUM(cost_usd), 0) AS usd, COUNT(*) AS calls FROM model_runs GROUP BY role ORDER BY usd DESC`).all(),
  };
}
