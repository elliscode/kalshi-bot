// Writes a trade and its ledger entries (stake, fee) in one transaction. Shared by both modes:
// PAPER records the modelled fill, LIVE records Kalshi's actual fill.
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import { TICKS_PER_DOLLAR } from '../money.ts';
import { postTransaction } from '../paper/bankroll.ts';
import { openTradeForTicker } from '../paper/trades.ts';
import { winProbability } from '../strategy/ev.ts';
import type { TradeDecision } from './ExecutionService.ts';

export interface ActualFill {
  contracts: number;
  contractPrice: number; // average, ticks
  cost: number; // ticks, before fees
  fees: number; // ticks
}

export interface TradeMeta {
  mode: 'PAPER' | 'LIVE';
  kalshiOrderId: string | null;
  clientOrderId: string | null;
}

export function recordTrade(db: DB, d: TradeDecision, fill: ActualFill, meta: TradeMeta, now: Date = new Date()): number {
  return db.transaction(() => {
    if (openTradeForTicker(db, d.ticker)) throw new Error('A position in ' + d.ticker + ' is already open');
    const payout = fill.contracts * TICKS_PER_DOLLAR;
    const ev = Math.round(winProbability(d.direction, d.modelProbability) * payout - fill.cost - fill.fees);
    const r = db.prepare(`INSERT INTO paper_trades (
        run_id, ticker, event_ticker, market_question, opened_at, close_time, expected_resolution_at,
        direction, contracts, contract_price, cost, estimated_fees, bet_amount, market_probability,
        model_probability, probability_edge_pts, model_confidence, estimated_gross_payout,
        estimated_net_profit, expected_value, reasoning, news_article_ids, model_provider, model_name,
        prompt_version, prediction_id, snapshot_id, orderbook_json,
        mode, kalshi_order_id, client_order_id, modelled_contract_price, modelled_fees)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      d.runId, d.ticker, d.eventTicker, d.marketQuestion, nowIso(now), d.closeTime, d.expectedResolutionAt,
      d.direction, fill.contracts, fill.contractPrice, fill.cost, fill.fees, d.betAmount, d.marketProbability,
      d.modelProbability, d.probabilityEdgePts, d.modelConfidence, payout, payout - fill.cost - fill.fees, ev,
      d.reasoning, JSON.stringify(d.newsArticleIds), d.modelProvider, d.modelName, d.promptVersion,
      d.predictionId, d.snapshotId, d.orderbookJson,
      meta.mode, meta.kalshiOrderId, meta.clientOrderId, d.contractPrice, d.estimatedFees,
    );
    const tradeId = Number(r.lastInsertRowid);
    const label = meta.mode === 'LIVE' ? 'LIVE' : 'paper';
    postTransaction(db, { tradeId, kind: 'stake', amount: -fill.cost, note: label + ': ' + fill.contracts + ' ' + d.direction + ' ' + d.ticker }, now);
    if (fill.fees > 0) {
      postTransaction(db, { tradeId, kind: 'fee', amount: -fill.fees, note: meta.mode === 'LIVE' ? 'Kalshi fee (actual)' : 'Kalshi taker fee (modelled)' }, now);
    }
    return tradeId;
  })();
}
