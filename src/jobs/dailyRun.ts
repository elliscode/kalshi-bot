// The daily pipeline: news -> summaries -> markets -> eligibility -> predictions -> EV -> rank ->
// at most one paper trade. Any data or model failure ends in NO TRADE, never a guessed trade.
import type { Config } from '../config/config.ts';
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import type { KalshiClient } from '../kalshi/KalshiClient.ts';
import { insertSnapshot, loadEvents, loadSeries, upsertMarket, type CachedEvent, type CachedSeries } from '../kalshi/store.ts';
import type { Market } from '../kalshi/types.ts';
import { dollarsToTicks, formatDollars, formatPct } from '../money.ts';
import type { NewsModel } from '../models/NewsModel.ts';
import { AFTER_THE_DECISION, type TradeExplainer } from '../models/TradeExplainer.ts';
import {
  articleRef, parseArticleRef, type EventContext, type MarketPrediction, type NewsItem, type PredictionModel,
} from '../models/PredictionModel.ts';
import { recordModelRun } from '../models/record.ts';
import { ModelCallError } from '../models/types.ts';
import type { FeedIngestor } from '../news/FeedIngestor.ts';
import { ingestFeeds, recentArticles } from '../news/ingest.ts';
import { summarizeRecent } from '../news/summarize.ts';
import {
  BUST_REASON, currentBalance, ensureExperiment, experimentDay, getExperiment, isBust, snapshotBankroll, stopExperiment,
} from '../paper/bankroll.ts';
import type { ExecutionService } from '../execution/ExecutionService.ts';
import { pauseState } from '../live/killSwitch.ts';
import { modeLabel } from '../live/mode.ts';
import { openTrades, tradesOpenedOn } from '../paper/trades.ts';
import { askLevels, bestPosition, fillWithinBudget, marketProbability, positionFromFills, type Position } from '../strategy/ev.ts';
import { ineligibleReason } from '../strategy/eligibility.ts';
import { compareCandidates, disqualification, edgePoints } from '../strategy/rank.ts';
import { tierFor } from '../strategy/sizing.ts';
import { addHours, localDate, mapPool } from '../time.ts';
import { RunLog } from './runLog.ts';

export interface DailyRunDeps {
  db: DB;
  cfg: Config;
  kalshi: KalshiClient;
  ingestor: FeedIngestor;
  newsModel: NewsModel;
  predictionModel: PredictionModel;
  executor: ExecutionService;
  // Explains the chosen trade when the prediction provider writes no reasoning (Decisions API).
  explainer?: TradeExplainer;
  now?: () => Date;
  dryRun?: boolean;
  fetchPages?: boolean;
  maxEvents?: number;
  echo?: boolean;
}

export interface DailyRunResult {
  runId: string | null;
  status: 'ok' | 'failed' | 'skipped';
  decision: string;
  decisionReason: string;
  tradeId: number | null;
}

class DataFailure extends Error {}

const FILL_ATTEMPTS = 3;

let running = false;

export function isDailyRunInProgress(): boolean {
  return running;
}

function nextRunId(db: DB, date: string): string {
  const row = db.prepare('SELECT COUNT(*) AS n FROM strategy_runs WHERE run_id LIKE ?').get(date + '-%') as { n: number };
  return date + '-' + String(row.n + 1).padStart(3, '0');
}

interface ScoredCandidate {
  market: Market;
  event: CachedEvent;
  series: CachedSeries;
  snapshotId: number;
  prediction: MarketPrediction;
  predictionId: number;
  marketProbability: number;
  edgePts: number;
  position: Position | null;
  rank: number | null;
  qualifyReason: string | null;
}

export async function runDaily(deps: DailyRunDeps): Promise<DailyRunResult> {
  if (running) throw new Error('A daily run is already in progress');
  running = true;
  try {
    return await runDailyInner(deps);
  } finally {
    running = false;
  }
}

async function runDailyInner(deps: DailyRunDeps): Promise<DailyRunResult> {
  const { db, cfg, kalshi } = deps;
  const clock = deps.now ?? (() => new Date());
  const startedAt = clock();
  const log = new RunLog(deps.echo ?? true);

  // 1. Guards ------------------------------------------------------------------------------------
  // A dry run never starts the experiment clock or touches the ledger: before the first real run
  // it sizes bets from the configured starting bankroll.
  const exp = deps.dryRun ? getExperiment(db) : ensureExperiment(db, cfg, startedAt);
  const day = exp ? experimentDay(exp, startedAt, cfg.timezone) : 1;
  const bankroll = () => (exp ? currentBalance(db) : dollarsToTicks(cfg.experiment.startingBankrollDollars));
  const runId = nextRunId(db, localDate(startedAt, cfg.timezone));
  // Out of money stops trading only: news, summaries, markets, predictions and ranking still run
  // every day so the data keeps building up.
  let cannotTrade: string | null = exp?.stopped_at ? 'experiment stopped: ' + exp.stop_reason : null;
  if (!cannotTrade && exp && isBust(db)) {
    stopExperiment(db, BUST_REASON, startedAt);
    cannotTrade = 'bankroll is below $1 with no open positions';
  }

  db.prepare(`INSERT INTO strategy_runs (run_id, mode, dry_run, started_at, status) VALUES (?, ?, ?, ?, 'running')`)
    .run(runId, deps.executor.mode, deps.dryRun ? 1 : 0, nowIso(startedAt));
  log.line('RUN ' + runId + '  [' + modeLabel(cfg) + ']' + (deps.dryRun ? ' (DRY RUN)' : '') + '  day ' + day + (exp ? '' : ' (experiment not started yet)'));

  const counts: Record<string, number> = {};
  let decision = 'NO TRADE';
  let decisionReason = '';
  let tradeId: number | null = null;
  let status: DailyRunResult['status'] = 'ok';

  try {
    const result = await pipeline();
    decision = result.decision;
    decisionReason = result.reason;
    tradeId = result.tradeId;
  } catch (err) {
    status = 'failed';
    decision = 'NO TRADE';
    decisionReason = 'DATA/ANALYSIS FAILURE: ' + (err instanceof Error ? err.message : String(err));
    log.line('');
    log.line('NO TRADE — DATA/ANALYSIS FAILURE');
    log.line('  ' + decisionReason);
    if (!(err instanceof DataFailure) && err instanceof Error && err.stack) log.line(err.stack);
  }

  const cost = db.prepare(`SELECT SUM(cost_usd) AS c, COUNT(*) AS n, SUM(cost_usd IS NULL) AS unknown,
      SUM(CASE WHEN role = 'prediction' THEN input_tokens END) AS predIn,
      SUM(CASE WHEN role = 'prediction' THEN cached_input_tokens END) AS predCached
    FROM model_runs WHERE run_id = ?`)
    .get(runId) as { c: number | null; n: number; unknown: number | null; predIn: number | null; predCached: number | null };
  log.line('');
  log.line('Model calls: ' + cost.n + ', estimated cost ' + (cost.c === null ? 'unknown' : '$' + cost.c.toFixed(4)) +
    (cost.unknown ? ' (' + cost.unknown + ' calls without pricing in config)' : ''));
  if (cost.predIn) {
    log.line('Prediction prompt cache: ' + (cost.predCached ?? 0).toLocaleString('en-US') + ' of ' + cost.predIn.toLocaleString('en-US') +
      ' input tokens cached (' + Math.round(((cost.predCached ?? 0) / cost.predIn) * 100) + '%)');
  }
  if (exp) snapshotBankroll(db, cfg.timezone, clock());
  db.prepare(`UPDATE strategy_runs SET finished_at = ?, status = ?, counts_json = ?, decision = ?, decision_reason = ?,
      trade_id = ?, estimated_cost_usd = ?, log = ? WHERE run_id = ?`)
    .run(nowIso(clock()), status, JSON.stringify(counts), decision, decisionReason, tradeId, cost.c, log.text(), runId);
  return { runId, status, decision, decisionReason, tradeId };

  async function pipeline(): Promise<{ decision: string; reason: string; tradeId: number | null }> {
    const now = startedAt;
    const since = addHours(now, -cfg.news.lookbackHours);

    // 2. News ------------------------------------------------------------------------------------
    log.line('');
    log.line('News:');
    const ingest = await ingestFeeds(db, deps.ingestor, {
      since,
      minBodyChars: cfg.news.minBodyChars,
      maxBodyChars: cfg.news.maxBodyChars,
      fetchPages: deps.fetchPages ?? true,
      log: log.line,
    });
    Object.assign(counts, { feeds: ingest.feeds, feedErrors: ingest.feedErrors, articlesNew: ingest.newArticles, articlesDuplicate: ingest.duplicates });
    if (ingest.feeds > 0 && ingest.feedErrors === ingest.feeds) throw new DataFailure('every news feed failed');

    // 3. Summaries -------------------------------------------------------------------------------
    const sums = await summarizeRecent(db, deps.newsModel, cfg, runId, since, log.line);
    Object.assign(counts, { articlesRecent: sums.recent, summarized: sums.summarized, summaryFailed: sums.failed });
    log.line('  ' + ingest.newArticles + ' articles ingested (' + ingest.duplicates + ' duplicates skipped)');
    log.line('  ' + sums.recent + ' articles in the last ' + cfg.news.lookbackHours + 'h, ' + (sums.summarized + sums.alreadySummarized) + ' summarized');
    log.line('  ' + sums.failed + ' skipped/failed');
    if (sums.recent > 0 && sums.summarized + sums.alreadySummarized === 0) throw new DataFailure('no article could be summarized');

    const news: NewsItem[] = recentArticles(db, since)
      .filter((a) => a.summary)
      .slice(0, cfg.news.maxArticlesInPrompt)
      .sort((a, b) => a.id - b.id) // stable order keeps the shared prompt prefix identical
      .map((a) => ({ id: articleRef(a.id), title: a.title, source: a.feed_name, publishedAt: a.published_at, summary: a.summary! }));

    // 4. Markets ---------------------------------------------------------------------------------
    log.line('');
    log.line('Markets:');
    const minClose = addHours(now, cfg.markets.minHoursToClose);
    const maxClose = addHours(now, cfg.markets.horizonHours);
    log.progress('  fetching open markets from Kalshi...');
    const markets = await kalshi.listOpenMarketsClosingBetween(minClose, maxClose);
    counts.marketsRetrieved = markets.length;
    if (markets.length === 0) throw new DataFailure('Kalshi returned no open markets in the window');

    let metaErrors = 0;
    const onMetaError = (t: string, e: unknown) => {
      metaErrors++;
      if (metaErrors <= 5) log.line('  metadata fetch failed for ' + t + ': ' + String(e));
    };
    const eventTickers = [...new Set(markets.map((m) => m.eventTicker))];
    const every25 = (what: string, total: number) => (n: number) => {
      if (n === 1 || n % 25 === 0) log.progress('  fetching ' + what + ' details: ' + n + ' (of up to ' + total + ', cached after the first run)');
    };
    const events = await loadEvents(db, kalshi, eventTickers, now, onMetaError, every25('event', eventTickers.length));
    const excluded = new Set(cfg.markets.excludedCategories.map((c) => c.toLowerCase()));
    const kept = markets.filter((m) => {
      const e = events.get(m.eventTicker);
      return !e || !excluded.has(e.category.toLowerCase());
    });
    const seriesTickers = [...new Set(kept.map((m) => events.get(m.eventTicker)?.seriesTicker).filter((s): s is string => !!s))];
    const series = await loadSeries(db, kalshi, seriesTickers, now, onMetaError, every25('series', seriesTickers.length));
    const keptAfterSeries = kept.filter((m) => {
      const s = series.get(events.get(m.eventTicker)?.seriesTicker ?? '');
      return !s || !excluded.has(s.category.toLowerCase());
    });
    counts.marketsExcludedCategory = markets.length - keptAfterSeries.length;

    const snapshotIds = new Map<string, number>();
    db.transaction(() => {
      for (const m of keptAfterSeries) {
        upsertMarket(db, m, events.get(m.eventTicker)?.seriesTicker ?? null, now);
        snapshotIds.set(m.ticker, insertSnapshot(db, m, runId, now));
      }
    })();

    // 5. Eligibility -----------------------------------------------------------------------------
    const tier = tierFor(bankroll());
    const insertCandidate = db.prepare(`INSERT INTO candidates (run_id, ticker, event_ticker, category, snapshot_id, prediction_id,
        eligible, ineligible_reason, market_probability, model_probability, model_confidence, edge_pts, direction, entry_price,
        contracts, cost, fee, payout, ev, ev_per_dollar, qualifies, qualify_reason, rank, close_time, created_at)
      VALUES (@run_id, @ticker, @event_ticker, @category, @snapshot_id, @prediction_id, @eligible, @ineligible_reason,
        @market_probability, @model_probability, @model_confidence, @edge_pts, @direction, @entry_price, @contracts, @cost,
        @fee, @payout, @ev, @ev_per_dollar, @qualifies, @qualify_reason, @rank, @close_time, @created_at)`);
    const blank = {
      prediction_id: null, market_probability: null, model_probability: null, model_confidence: null, edge_pts: null,
      direction: null, entry_price: null, contracts: null, cost: null, fee: null, payout: null, ev: null, ev_per_dollar: null,
      qualifies: null, qualify_reason: null, rank: null,
    };
    const candidateBase = (m: Market) => ({
      run_id: runId, ticker: m.ticker, event_ticker: m.eventTicker, category: events.get(m.eventTicker)?.category ?? null,
      snapshot_id: snapshotIds.get(m.ticker) ?? null, close_time: m.closeTime, created_at: nowIso(now),
    });

    const eligible: Market[] = [];
    const reasons = new Map<string, number>();
    db.transaction(() => {
      for (const m of keptAfterSeries) {
        const event = events.get(m.eventTicker);
        const s = event ? series.get(event.seriesTicker) : undefined;
        const reason = !event ? 'event metadata unavailable'
          : !s ? 'series metadata unavailable'
          : ineligibleReason(m, { minClose, maxClose, feeSchedule: s.fee, rules: cfg.eligibility });
        if (reason) {
          reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
          insertCandidate.run({ ...blank, ...candidateBase(m), eligible: 0, ineligible_reason: reason });
        } else {
          eligible.push(m);
        }
      }
    })();
    counts.marketsEligible = eligible.length;
    log.line('  ' + markets.length + ' markets retrieved (closing in ' + cfg.markets.minHoursToClose + '-' + cfg.markets.horizonHours + 'h)');
    log.line('  ' + counts.marketsExcludedCategory + ' excluded by category (' + cfg.markets.excludedCategories.join(', ') + ')');
    log.line('  ' + eligible.length + ' eligible');
    for (const [r, n] of [...reasons].sort((a, b) => b[1] - a[1])) log.line('    ineligible: ' + n + ' ' + r);
    if (metaErrors) log.line('  ' + metaErrors + ' event/series metadata fetches failed');

    // 6. Predictions (one call per event) -----------------------------------------------------------
    const byEvent = new Map<string, Market[]>();
    for (const m of eligible) byEvent.set(m.eventTicker, [...(byEvent.get(m.eventTicker) ?? []), m]);
    const volume = (ms: Market[]) => ms.reduce((s, m) => s + m.volume24h, 0);
    let eventList = [...byEvent.entries()].sort((a, b) => volume(b[1]) - volume(a[1]));
    const cap = Math.min(cfg.prediction.maxCallsPerRun, deps.maxEvents ?? Infinity);
    const capped = eventList.slice(cap);
    eventList = eventList.slice(0, cap);
    db.transaction(() => {
      for (const [, ms] of capped) {
        for (const m of ms) insertCandidate.run({ ...blank, ...candidateBase(m), eligible: 1, ineligible_reason: 'not analyzed: prediction call cap reached' });
      }
    })();

    const insertPrediction = db.prepare(`INSERT INTO predictions (run_id, ticker, event_ticker, snapshot_id, model_run_id,
        market_probability, model_probability, confidence, reasoning, relevant_article_ids, provider, model, prompt_version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const pm = deps.predictionModel;
    const scored: ScoredCandidate[] = [];
    let eventFailures = 0;
    let analyzed = 0;
    let eventsDone = 0;
    const cacheKey = 'kalshi-bot-' + runId;
    if (pm.prewarm && eventList.length) {
      try {
        const meta = await pm.prewarm(news, cacheKey);
        recordModelRun(db, runId, 'prewarm', meta, null, cfg.models.pricing);
      } catch (err) {
        // Only costs more; predictions still work without a warm cache.
        if (err instanceof ModelCallError) recordModelRun(db, runId, 'prewarm', err.meta, err.message, cfg.models.pricing);
        log.line('  prompt cache prewarm failed (continuing uncached): ' + (err instanceof Error ? err.message : String(err)));
      }
    }
    log.progress('  predicting ' + eventList.length + ' events (' + cfg.prediction.concurrency + ' at a time)...');

    await mapPool(eventList, cfg.prediction.concurrency, async ([eventTicker, ms]) => {
      const event = events.get(eventTicker)!;
      const s = series.get(event.seriesTicker)!;
      const ctx: EventContext = {
        eventTicker, title: event.title, subTitle: event.subTitle, category: event.category,
        markets: ms.map((m) => ({
          ticker: m.ticker, title: m.title, yesSubTitle: m.yesSubTitle,
          rules: [m.rulesPrimary, m.rulesSecondary].filter(Boolean).join(' '),
          closeTime: m.closeTime, marketProbability: marketProbability(m)!, yesBid: m.yesBid! / 10000, yesAsk: m.yesAsk! / 10000,
        })),
      };
      let predictions: MarketPrediction[];
      let modelRunId: number;
      try {
        const res = await pm.estimateProbabilities(ctx, news, cacheKey).finally(() => {
          eventsDone++;
          if (eventsDone % 10 === 0 || eventsDone === eventList.length) log.progress('  predictions: ' + eventsDone + '/' + eventList.length + ' events');
        });
        predictions = res.value;
        modelRunId = recordModelRun(db, runId, 'prediction', res.meta, null, cfg.models.pricing);
      } catch (err) {
        eventFailures++;
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof ModelCallError) recordModelRun(db, runId, 'prediction', err.meta, msg, cfg.models.pricing);
        log.line('  prediction failed for ' + eventTicker + ': ' + msg);
        for (const m of ms) insertCandidate.run({ ...blank, ...candidateBase(m), eligible: 1, ineligible_reason: 'prediction failed' });
        return;
      }
      const byTicker = new Map(predictions.map((p) => [p.ticker, p]));
      for (const m of ms) {
        const p = byTicker.get(m.ticker);
        if (!p) {
          insertCandidate.run({ ...blank, ...candidateBase(m), eligible: 1, ineligible_reason: 'model returned no prediction' });
          continue;
        }
        analyzed++;
        const mp = marketProbability(m)!;
        const predictionId = Number(insertPrediction.run(
          runId, m.ticker, m.eventTicker, snapshotIds.get(m.ticker) ?? null, modelRunId, mp, p.modelProbability, p.confidence,
          p.reasoning, JSON.stringify(p.relevantArticleIds), pm.provider, pm.model, pm.predictionPromptVersion, nowIso(now),
        ).lastInsertRowid);
        scored.push({
          market: m, event, series: s, snapshotId: snapshotIds.get(m.ticker)!, prediction: p, predictionId,
          marketProbability: mp, edgePts: edgePoints(p.modelProbability, mp),
          position: tier.bet > 0 ? bestPosition(m, p.modelProbability, tier.bet, s.fee) : null,
          rank: null, qualifyReason: null,
        });
      }
    });
    counts.eventsPredicted = eventList.length - eventFailures;
    counts.eventFailures = eventFailures;
    counts.eventsCapped = capped.length;
    counts.marketsAnalyzed = analyzed;
    log.line('  ' + analyzed + ' analyzed (' + eventList.length + ' events, ' + eventFailures + ' failed' +
      (capped.length ? ', ' + capped.length + ' events over the call cap' : '') + ')');
    if (eventList.length > 0 && eventFailures === eventList.length) throw new DataFailure('every prediction call failed');

    // 7-8. Score and rank ------------------------------------------------------------------------------
    const tradable = scored.filter((c) => c.position);
    tradable.sort((a, b) => compareCandidates(toScored(a), toScored(b)));
    tradable.forEach((c, i) => {
      c.rank = i + 1;
      c.qualifyReason = disqualification(toScored(c), cfg.strategy);
    });
    db.transaction(() => {
      for (const c of scored) {
        const p = c.position;
        insertCandidate.run({
          ...blank, ...candidateBase(c.market), eligible: 1,
          ineligible_reason: p ? null : 'no affordable position at the quote',
          prediction_id: c.predictionId, market_probability: c.marketProbability,
          model_probability: c.prediction.modelProbability, model_confidence: c.prediction.confidence, edge_pts: c.edgePts,
          direction: p?.direction ?? null, entry_price: p?.avgPrice ?? null, contracts: p?.contracts ?? null,
          cost: p?.cost ?? null, fee: p?.fee ?? null, payout: p?.payout ?? null, ev: p?.ev ?? null,
          ev_per_dollar: p?.evPerDollar ?? null, qualifies: p ? (c.qualifyReason ? 0 : 1) : null,
          qualify_reason: c.qualifyReason, rank: c.rank,
        });
      }
    })();
    const qualifying = tradable.filter((c) => !c.qualifyReason);
    counts.qualifying = qualifying.length;
    log.line('  ' + qualifying.length + ' pass the trade thresholds (EV/$ >= ' + cfg.strategy.minEvPerDollar +
      ', edge >= ' + cfg.strategy.minEdgePts + ' pts, confidence >= ' + cfg.strategy.minConfidence + ')');
    for (const c of tradable.slice(0, 5)) {
      log.line('    #' + c.rank + ' ' + c.market.ticker + ' ' + c.position!.direction + ' market ' + formatPct(c.marketProbability) +
        ' -> AI ' + formatPct(c.prediction.modelProbability) + ' (' + signed(c.edgePts) + ' pts), EV ' + formatDollars(c.position!.ev) +
        (c.qualifyReason ? ' [' + c.qualifyReason + ']' : ''));
    }

    // 9. Decide ----------------------------------------------------------------------------------
    log.line('');
    log.line('Decision:');
    if (cannotTrade) {
      log.line('  NO TRADE — NOT TRADING (' + cannotTrade + ')');
      return { decision: 'NO TRADE', reason: 'NOT TRADING: ' + cannotTrade, tradeId: null };
    }
    // At most one new paper trade per local day; earlier positions may still be open.
    const today = tradesOpenedOn(db, localDate(now, cfg.timezone), cfg.timezone);
    if (today.length) {
      log.line('  NO TRADE — ALREADY TRADED TODAY (#' + today[0].id + ' ' + today[0].ticker + ')');
      return { decision: 'NO TRADE', reason: 'ALREADY TRADED TODAY: ' + today[0].ticker, tradeId: null };
    }
    const pause = pauseState(db);
    if (pause.paused) {
      log.line('  NO TRADE — TRADING PAUSED (' + pause.reason + ')');
      return { decision: 'NO TRADE', reason: 'TRADING PAUSED: ' + pause.reason, tradeId: null };
    }
    if (tier.bet <= 0) {
      log.line('  NO TRADE — no cash available');
      return { decision: 'NO TRADE', reason: 'no cash available', tradeId: null };
    }
    if (!qualifying.length) {
      log.line('  NO TRADE — no market has sufficient edge after fees');
      return { decision: 'NO TRADE', reason: 'no market has sufficient edge after fees', tradeId: null };
    }
    const held = new Set(openTrades(db).map((t) => t.ticker));
    const fresh = qualifying.filter((c) => !held.has(c.market.ticker));
    if (!fresh.length) {
      log.line('  NO TRADE — every qualifying market already has an open position');
      return { decision: 'NO TRADE', reason: 'every qualifying market already has an open position', tradeId: null };
    }

    // LIVE: Kalshi holds cash per shard and an order only draws on its market's shard. Go down the
    // ranking past markets whose shard can't pay for the position.
    let funded = fresh;
    if (deps.executor.shardBalances) {
      const cash = await deps.executor.shardBalances();
      const shardCash = (i: number) => cash.get(i) ?? 0;
      funded = fresh.filter((c) => shardCash(c.market.exchangeIndex) >= c.position!.cost + c.position!.fee);
      for (const c of fresh.filter((x) => !funded.includes(x))) {
        log.line('  skipped ' + c.market.ticker + ': Kalshi shard ' + c.market.exchangeIndex + ' has ' +
          formatDollars(shardCash(c.market.exchangeIndex)) + ', position needs ' + formatDollars(c.position!.cost + c.position!.fee));
      }
      if (!funded.length) {
        const shards = [...new Set(fresh.map((c) => c.market.exchangeIndex))].sort((a, b) => a - b)
          .map((i) => 'shard ' + i + ' ' + formatDollars(shardCash(i))).join(', ');
        log.line('  NO TRADE — not enough Kalshi cash on any qualifying market\'s shard (' + shards + ')');
        return { decision: 'NO TRADE', reason: 'not enough Kalshi cash on any qualifying market\'s shard (' + shards + ')', tradeId: null };
      }
    }

    let lastFailure: string | null = null;
    for (const c of funded.slice(0, FILL_ATTEMPTS)) {
      const book = await kalshi.getOrderbook(c.market.ticker);
      const direction = c.position!.direction;
      const fills = fillWithinBudget(askLevels(direction, book), tier.bet, c.series.fee);
      const pos = positionFromFills(direction, fills, c.prediction.modelProbability, c.series.fee);
      const why = !pos ? 'no liquidity in the order book' : disqualification(toScored({ ...c, position: pos }), cfg.strategy);
      if (!pos || why) {
        log.line('  skipped ' + c.market.ticker + ' at fill time: ' + why);
        continue;
      }
      const question = c.market.title + (c.market.yesSubTitle && !c.market.title.includes(c.market.yesSubTitle) ? ' — ' + c.market.yesSubTitle : '');
      log.line('  Market: ' + question + ' (' + c.market.ticker + ')');
      log.line('  Direction: ' + direction);
      log.line('  Market probability: ' + formatPct(c.marketProbability));
      log.line('  Model probability: ' + formatPct(c.prediction.modelProbability));
      log.line('  Edge: ' + signed(c.edgePts) + ' pts');
      log.line('  Fill: ' + pos.contracts + ' @ ' + formatDollars(pos.avgPrice) + ' = ' + formatDollars(pos.cost) + ' + fee ' + formatDollars(pos.fee));
      log.line('  Bet: ' + formatDollars(tier.bet) + ' tier, EV ' + formatDollars(pos.ev) + ' (' + (pos.evPerDollar * 100).toFixed(1) + '% per $)');
      // The Decisions API writes no reasoning: explain the chosen trade, labelled as written after
      // the decision. A failed explanation doesn't block the trade.
      let reasoning = c.prediction.reasoning;
      let articleRefs = c.prediction.relevantArticleIds;
      if (!pm.writesReasoning) {
        reasoning = AFTER_THE_DECISION + '(explanation unavailable)';
        if (deps.explainer) {
          try {
            const ex = await deps.explainer.explainTrade({
              ticker: c.market.ticker, title: c.market.title, yesSubTitle: c.market.yesSubTitle,
              rules: [c.market.rulesPrimary, c.market.rulesSecondary].filter(Boolean).join(' '), closeTime: c.market.closeTime,
              direction, marketProbability: c.marketProbability, modelProbability: c.prediction.modelProbability,
            }, news);
            recordModelRun(db, runId, 'explanation', ex.meta, null, cfg.models.pricing);
            reasoning = AFTER_THE_DECISION + ex.value.explanation;
            articleRefs = ex.value.relevantArticleIds;
          } catch (err) {
            if (err instanceof ModelCallError) recordModelRun(db, runId, 'explanation', err.meta, err.message, cfg.models.pricing);
            log.line('  explanation failed (trading anyway): ' + (err instanceof Error ? err.message : String(err)));
          }
        }
        log.line('  ' + reasoning);
      }
      if (deps.dryRun) {
        log.line('  DRY RUN — no trade recorded' + (deps.executor.mode === 'LIVE' ? ', no order placed' : ''));
        return { decision: 'NO TRADE', reason: 'DRY RUN — would trade ' + direction + ' ' + c.market.ticker, tradeId: null };
      }
      const opened = await deps.executor.open({
        runId, ticker: c.market.ticker, eventTicker: c.market.eventTicker, exchangeIndex: c.market.exchangeIndex, marketQuestion: question,
        closeTime: c.market.closeTime, expectedResolutionAt: c.market.expectedExpirationTime ?? c.market.closeTime,
        direction, contracts: pos.contracts, contractPrice: pos.avgPrice, cost: pos.cost, estimatedFees: pos.fee,
        limitPrice: Math.max(...pos.fills.map((f) => f.price)),
        betAmount: tier.bet, marketProbability: c.marketProbability, modelProbability: c.prediction.modelProbability,
        probabilityEdgePts: c.edgePts, modelConfidence: c.prediction.confidence, estimatedGrossPayout: pos.payout,
        estimatedNetProfit: pos.payout - pos.cost - pos.fee, expectedValue: pos.ev, reasoning,
        newsArticleIds: articleRefs.map(parseArticleRef).filter((n): n is number => n !== null),
        modelProvider: pm.provider, modelName: pm.model, promptVersion: pm.predictionPromptVersion,
        predictionId: c.predictionId, snapshotId: c.snapshotId, orderbookJson: JSON.stringify(book.raw),
      }, clock());
      if (opened.tradeId === null) {
        log.line('  ' + deps.executor.mode + ' order not opened: ' + opened.reason);
        lastFailure = opened.reason;
        if (opened.tryNext) continue;
        return { decision: 'NO TRADE', reason: opened.reason, tradeId: null };
      }
      const t = db.prepare('SELECT contracts, contract_price, cost, estimated_fees FROM paper_trades WHERE id = ?').get(opened.tradeId) as
        { contracts: number; contract_price: number; cost: number; estimated_fees: number };
      if (deps.executor.mode === 'LIVE') {
        log.line('  Filled on Kalshi: ' + t.contracts + ' @ ' + formatDollars(t.contract_price) + ' = ' + formatDollars(t.cost) +
          ' + fee ' + formatDollars(t.estimated_fees) + (t.contracts < pos.contracts ? ' (partial)' : ''));
      }
      log.line('  ' + deps.executor.mode + ' TRADE #' + opened.tradeId + ' recorded');
      return { decision: 'TRADE', reason: direction + ' ' + c.market.ticker, tradeId: opened.tradeId };
    }
    const reason = lastFailure ?? 'edge disappeared at fill time';
    log.line('  NO TRADE — ' + reason);
    return { decision: 'NO TRADE', reason, tradeId: null };
  }
}

function toScored(c: ScoredCandidate) {
  return {
    ticker: c.market.ticker,
    direction: c.position!.direction,
    edgePts: c.edgePts,
    confidence: c.prediction.confidence,
    ev: c.position!.ev,
    evPerDollar: c.position!.evPerDollar,
  };
}

function signed(n: number): string {
  return (n >= 0 ? '+' : '') + n.toFixed(1);
}
