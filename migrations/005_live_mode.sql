-- PAPER/LIVE mode. A database belongs to one mode (and, for LIVE, one Kalshi environment), set
-- when the experiment starts; the app refuses to run a different mode against it.
ALTER TABLE experiment ADD COLUMN mode TEXT NOT NULL DEFAULT 'PAPER';
ALTER TABLE experiment ADD COLUMN kalshi_environment TEXT;
ALTER TABLE strategy_runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'PAPER';

-- Trades (paper or live; the table keeps its original name). For LIVE trades the price/fee
-- columns hold Kalshi's actual fills, and modelled_* keep what the strategy expected.
ALTER TABLE paper_trades ADD COLUMN mode TEXT NOT NULL DEFAULT 'PAPER';
ALTER TABLE paper_trades ADD COLUMN kalshi_order_id TEXT;
ALTER TABLE paper_trades ADD COLUMN client_order_id TEXT;
ALTER TABLE paper_trades ADD COLUMN modelled_contract_price INTEGER;
ALTER TABLE paper_trades ADD COLUMN modelled_fees INTEGER;

DROP TRIGGER paper_trades_decision_immutable;
CREATE TRIGGER paper_trades_decision_immutable
BEFORE UPDATE OF run_id, ticker, event_ticker, market_question, opened_at, close_time,
  expected_resolution_at, direction, contracts, contract_price, cost, estimated_fees, bet_amount,
  market_probability, model_probability, probability_edge_pts, model_confidence,
  estimated_gross_payout, estimated_net_profit, expected_value, reasoning, news_article_ids,
  model_provider, model_name, prompt_version, prediction_id, snapshot_id, orderbook_json,
  mode, kalshi_order_id, client_order_id, modelled_contract_price, modelled_fees
ON paper_trades
BEGIN SELECT RAISE(ABORT, 'paper_trades decision fields are immutable'); END;

-- Every live order attempt, including ones that didn't fill or whose outcome was unknown.
CREATE TABLE live_orders (
  id INTEGER PRIMARY KEY,
  run_id TEXT,
  client_order_id TEXT NOT NULL UNIQUE,
  ticker TEXT NOT NULL,
  direction TEXT NOT NULL,             -- YES | NO
  book_side TEXT NOT NULL,             -- bid (YES) | ask (NO)
  count INTEGER NOT NULL,
  limit_yes_price INTEGER NOT NULL,    -- ticks, the YES price sent to Kalshi
  status TEXT NOT NULL,                -- submitting | filled | partial | unfilled | rejected | unknown | reconciled
  kalshi_order_id TEXT,
  fill_count INTEGER,
  trade_id INTEGER REFERENCES paper_trades(id),
  request_json TEXT NOT NULL,
  response_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Small key/value store: the trading kill switch and the last reconciliation result.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
