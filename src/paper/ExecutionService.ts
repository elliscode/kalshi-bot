// The execution layer is the only part that differs between PAPER and a future LIVE mode. Only
// the paper implementation exists; live trading is deliberately not implemented.
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import { currentBalance, postTransaction } from './bankroll.ts';
import { openTradeForTicker } from './trades.ts';

export interface TradeDecision {
  runId: string;
  ticker: string;
  eventTicker: string;
  marketQuestion: string;
  closeTime: string | null;
  expectedResolutionAt: string | null;
  direction: 'YES' | 'NO';
  contracts: number;
  contractPrice: number;
  cost: number;
  estimatedFees: number;
  betAmount: number;
  marketProbability: number;
  modelProbability: number;
  probabilityEdgePts: number;
  modelConfidence: number;
  estimatedGrossPayout: number;
  estimatedNetProfit: number;
  expectedValue: number;
  reasoning: string;
  newsArticleIds: number[];
  modelProvider: string;
  modelName: string;
  promptVersion: string;
  predictionId: number | null;
  snapshotId: number | null;
  orderbookJson: string | null;
}

export interface ExecutionService {
  readonly mode: 'PAPER';
  open(decision: TradeDecision, now?: Date): number;
}

export class PaperExecutionService implements ExecutionService {
  readonly mode = 'PAPER' as const;
  private readonly db: DB;

  constructor(db: DB) {
    this.db = db;
  }

  // Records the trade and debits stake and fee, atomically. Returns the trade id.
  open(d: TradeDecision, now: Date = new Date()): number {
    return this.db.transaction(() => {
      if (openTradeForTicker(this.db, d.ticker)) throw new Error('A paper position in ' + d.ticker + ' is already open');
      const total = d.cost + d.estimatedFees;
      if (total > currentBalance(this.db)) throw new Error('Insufficient fake bankroll for this position');
      const r = this.db.prepare(`INSERT INTO paper_trades (
          run_id, ticker, event_ticker, market_question, opened_at, close_time, expected_resolution_at,
          direction, contracts, contract_price, cost, estimated_fees, bet_amount, market_probability,
          model_probability, probability_edge_pts, model_confidence, estimated_gross_payout,
          estimated_net_profit, expected_value, reasoning, news_article_ids, model_provider, model_name,
          prompt_version, prediction_id, snapshot_id, orderbook_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        d.runId, d.ticker, d.eventTicker, d.marketQuestion, nowIso(now), d.closeTime, d.expectedResolutionAt,
        d.direction, d.contracts, d.contractPrice, d.cost, d.estimatedFees, d.betAmount, d.marketProbability,
        d.modelProbability, d.probabilityEdgePts, d.modelConfidence, d.estimatedGrossPayout,
        d.estimatedNetProfit, d.expectedValue, d.reasoning, JSON.stringify(d.newsArticleIds), d.modelProvider,
        d.modelName, d.promptVersion, d.predictionId, d.snapshotId, d.orderbookJson,
      );
      const tradeId = Number(r.lastInsertRowid);
      postTransaction(this.db, { tradeId, kind: 'stake', amount: -d.cost, note: d.contracts + ' ' + d.direction + ' ' + d.ticker }, now);
      if (d.estimatedFees > 0) postTransaction(this.db, { tradeId, kind: 'fee', amount: -d.estimatedFees, note: 'Kalshi taker fee (modelled)' }, now);
      return tradeId;
    })();
  }
}
