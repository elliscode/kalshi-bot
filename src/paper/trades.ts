import type { DB } from '../db/db.ts';
import { localDate } from '../time.ts';

export interface PaperTradeRow {
  id: number;
  run_id: string;
  ticker: string;
  event_ticker: string;
  market_question: string;
  opened_at: string;
  close_time: string | null;
  expected_resolution_at: string | null;
  direction: 'YES' | 'NO';
  contracts: number;
  contract_price: number;
  cost: number;
  estimated_fees: number;
  bet_amount: number;
  market_probability: number;
  model_probability: number;
  probability_edge_pts: number;
  model_confidence: number;
  estimated_gross_payout: number;
  estimated_net_profit: number;
  expected_value: number;
  reasoning: string;
  news_article_ids: string;
  model_provider: string;
  model_name: string;
  prompt_version: string;
  prediction_id: number | null;
  snapshot_id: number | null;
  orderbook_json: string | null;
  status: 'open' | 'won' | 'lost' | 'void';
  result: string | null;
  settlement_value: number | null;
  payout: number | null;
  actual_pnl: number | null;
  resolved_at: string | null;
  stale: number;
  mode: 'PAPER' | 'LIVE';
  kalshi_order_id: string | null;
  client_order_id: string | null;
  modelled_contract_price: number | null;
  modelled_fees: number | null;
}

// Several positions can be open at once (the limit is one new trade per day).
export function openTrades(db: DB): PaperTradeRow[] {
  return db.prepare("SELECT * FROM paper_trades WHERE status = 'open' ORDER BY id").all() as PaperTradeRow[];
}

export function openTradeForTicker(db: DB, ticker: string): PaperTradeRow | null {
  return (db.prepare("SELECT * FROM paper_trades WHERE status = 'open' AND ticker = ? LIMIT 1").get(ticker) as PaperTradeRow | undefined) ?? null;
}

// Trades opened on a local calendar date (YYYY-MM-DD in `timezone`).
export function tradesOpenedOn(db: DB, date: string, timezone: string): PaperTradeRow[] {
  const recent = db.prepare("SELECT * FROM paper_trades WHERE opened_at >= datetime(?, '-2 days') ORDER BY id")
    .all(date + 'T00:00:00Z') as PaperTradeRow[];
  return recent.filter((t) => localDate(new Date(t.opened_at), timezone) === date);
}

export function allTrades(db: DB): PaperTradeRow[] {
  return db.prepare('SELECT * FROM paper_trades ORDER BY id').all() as PaperTradeRow[];
}
