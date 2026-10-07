-- Initial schema. Money and prices are INTEGER "ticks": 1 tick = $0.0001, so $1.00 = 10000.
-- Timestamps are ISO-8601 UTC strings unless named *_ms.

CREATE TABLE experiment (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  started_at TEXT NOT NULL,
  start_date TEXT NOT NULL,            -- local date (config timezone) of day 1
  duration_days INTEGER NOT NULL,
  starting_bankroll INTEGER NOT NULL,
  stopped_at TEXT,
  stop_reason TEXT
);

-- News ------------------------------------------------------------------------------------------

CREATE TABLE feeds (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  added_at TEXT NOT NULL,
  last_fetched_at TEXT,
  last_error TEXT
);

CREATE TABLE articles (
  id INTEGER PRIMARY KEY,
  feed_id INTEGER NOT NULL REFERENCES feeds(id),
  guid TEXT,
  url TEXT NOT NULL,
  canonical_url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  published_at TEXT,
  ingested_at TEXT NOT NULL,
  body_text TEXT,
  body_source TEXT,                    -- 'feed' | 'page'
  raw_json TEXT NOT NULL
);
CREATE INDEX articles_guid ON articles(guid);
CREATE INDEX articles_published ON articles(published_at);

CREATE TABLE article_summaries (
  id INTEGER PRIMARY KEY,
  article_id INTEGER NOT NULL REFERENCES articles(id),
  summary TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  model_version TEXT,
  prompt_version TEXT NOT NULL,
  model_run_id INTEGER REFERENCES model_runs(id),
  created_at TEXT NOT NULL
);
CREATE INDEX article_summaries_article ON article_summaries(article_id);

CREATE TRIGGER article_summaries_no_update BEFORE UPDATE ON article_summaries
BEGIN SELECT RAISE(ABORT, 'article_summaries are append-only'); END;
CREATE TRIGGER article_summaries_no_delete BEFORE DELETE ON article_summaries
BEGIN SELECT RAISE(ABORT, 'article_summaries are append-only'); END;

-- Kalshi ----------------------------------------------------------------------------------------

CREATE TABLE kalshi_series (
  ticker TEXT PRIMARY KEY,
  title TEXT,
  category TEXT,
  fee_type TEXT,
  fee_multiplier REAL,
  raw_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

CREATE TABLE kalshi_events (
  ticker TEXT PRIMARY KEY,
  series_ticker TEXT,
  title TEXT,
  sub_title TEXT,
  category TEXT,
  raw_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

CREATE TABLE markets (
  ticker TEXT PRIMARY KEY,
  event_ticker TEXT NOT NULL,
  series_ticker TEXT,
  title TEXT NOT NULL,
  yes_sub_title TEXT,
  rules_primary TEXT,
  rules_secondary TEXT,
  close_time TEXT,
  expected_expiration_time TEXT,
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX markets_event ON markets(event_ticker);

CREATE TABLE market_snapshots (
  id INTEGER PRIMARY KEY,
  ticker TEXT NOT NULL,
  run_id TEXT,
  taken_at TEXT NOT NULL,
  status TEXT,
  yes_bid INTEGER,
  yes_ask INTEGER,
  no_bid INTEGER,
  no_ask INTEGER,
  yes_bid_size REAL,
  yes_ask_size REAL,
  last_price INTEGER,
  volume_24h REAL,
  volume REAL,
  open_interest REAL,
  close_time TEXT
);
CREATE INDEX market_snapshots_ticker ON market_snapshots(ticker, taken_at);

CREATE TABLE market_results (
  ticker TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  result TEXT NOT NULL,                -- 'yes' | 'no' | 'void' | other Kalshi value
  settlement_value INTEGER,            -- value of one YES contract, in ticks
  settled_at TEXT,
  recorded_at TEXT NOT NULL
);

-- Runs and models -------------------------------------------------------------------------------

CREATE TABLE strategy_runs (
  run_id TEXT PRIMARY KEY,             -- e.g. 2026-10-06-001
  dry_run INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,                -- running | ok | failed | skipped
  counts_json TEXT,
  decision TEXT,                       -- TRADE | NO TRADE
  decision_reason TEXT,
  trade_id INTEGER,
  estimated_cost_usd REAL,
  log TEXT
);

CREATE TABLE model_runs (
  id INTEGER PRIMARY KEY,
  run_id TEXT,
  role TEXT NOT NULL,                  -- summary | prediction
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  model_version TEXT,
  prompt_version TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  request_json TEXT NOT NULL,
  response_json TEXT,
  input_tokens INTEGER,
  cached_input_tokens INTEGER,
  output_tokens INTEGER,
  cost_usd REAL,
  latency_ms INTEGER,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX model_runs_run ON model_runs(run_id);

CREATE TABLE predictions (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL,
  ticker TEXT NOT NULL,
  event_ticker TEXT NOT NULL,
  snapshot_id INTEGER REFERENCES market_snapshots(id),
  model_run_id INTEGER REFERENCES model_runs(id),
  market_probability REAL NOT NULL,    -- what the model was shown
  model_probability REAL NOT NULL,
  confidence REAL NOT NULL,
  reasoning TEXT NOT NULL,
  relevant_article_ids TEXT NOT NULL,  -- JSON array of article ids
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX predictions_run ON predictions(run_id);
CREATE INDEX predictions_ticker ON predictions(ticker);

CREATE TRIGGER predictions_no_update BEFORE UPDATE ON predictions
BEGIN SELECT RAISE(ABORT, 'predictions are append-only'); END;
CREATE TRIGGER predictions_no_delete BEFORE DELETE ON predictions
BEGIN SELECT RAISE(ABORT, 'predictions are append-only'); END;

CREATE TABLE candidates (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL,
  ticker TEXT NOT NULL,
  event_ticker TEXT NOT NULL,
  category TEXT,
  snapshot_id INTEGER REFERENCES market_snapshots(id),
  prediction_id INTEGER REFERENCES predictions(id),
  eligible INTEGER NOT NULL,
  ineligible_reason TEXT,
  market_probability REAL,
  model_probability REAL,
  model_confidence REAL,
  edge_pts REAL,                       -- model - market, percentage points
  direction TEXT,                      -- YES | NO
  entry_price INTEGER,
  contracts INTEGER,
  cost INTEGER,
  fee INTEGER,
  payout INTEGER,                      -- gross payout if the direction wins
  ev INTEGER,                          -- expected value after fees, ticks
  ev_per_dollar REAL,
  qualifies INTEGER,                   -- passes the trade thresholds
  qualify_reason TEXT,
  rank INTEGER,
  close_time TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX candidates_run ON candidates(run_id, rank);

-- Paper trading ---------------------------------------------------------------------------------

CREATE TABLE paper_trades (
  id INTEGER PRIMARY KEY,
  -- Decision fields: immutable once written.
  run_id TEXT NOT NULL,
  ticker TEXT NOT NULL,
  event_ticker TEXT NOT NULL,
  market_question TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  close_time TEXT,
  expected_resolution_at TEXT,
  direction TEXT NOT NULL,
  contracts INTEGER NOT NULL,
  contract_price INTEGER NOT NULL,     -- average fill price, ticks
  cost INTEGER NOT NULL,               -- contracts x prices, before fees
  estimated_fees INTEGER NOT NULL,
  bet_amount INTEGER NOT NULL,         -- tier bet at decision time
  market_probability REAL NOT NULL,
  model_probability REAL NOT NULL,
  probability_edge_pts REAL NOT NULL,
  model_confidence REAL NOT NULL,
  estimated_gross_payout INTEGER NOT NULL,
  estimated_net_profit INTEGER NOT NULL,
  expected_value INTEGER NOT NULL,
  reasoning TEXT NOT NULL,
  news_article_ids TEXT NOT NULL,
  model_provider TEXT NOT NULL,
  model_name TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  prediction_id INTEGER REFERENCES predictions(id),
  snapshot_id INTEGER REFERENCES market_snapshots(id),
  orderbook_json TEXT,
  -- Resolution fields: the only columns that may change.
  status TEXT NOT NULL DEFAULT 'open',  -- open | won | lost | void
  result TEXT,
  settlement_value INTEGER,
  payout INTEGER,
  actual_pnl INTEGER,
  resolved_at TEXT,
  stale INTEGER NOT NULL DEFAULT 0
);

CREATE TRIGGER paper_trades_decision_immutable
BEFORE UPDATE OF run_id, ticker, event_ticker, market_question, opened_at, close_time,
  expected_resolution_at, direction, contracts, contract_price, cost, estimated_fees, bet_amount,
  market_probability, model_probability, probability_edge_pts, model_confidence,
  estimated_gross_payout, estimated_net_profit, expected_value, reasoning, news_article_ids,
  model_provider, model_name, prompt_version, prediction_id, snapshot_id, orderbook_json
ON paper_trades
BEGIN SELECT RAISE(ABORT, 'paper_trades decision fields are immutable'); END;
CREATE TRIGGER paper_trades_no_delete BEFORE DELETE ON paper_trades
BEGIN SELECT RAISE(ABORT, 'paper_trades cannot be deleted'); END;

CREATE TABLE bankroll_transactions (
  id INTEGER PRIMARY KEY,
  trade_id INTEGER REFERENCES paper_trades(id),
  kind TEXT NOT NULL,                  -- start | stake | fee | payout | refund
  amount INTEGER NOT NULL,             -- signed ticks
  balance_after INTEGER NOT NULL,
  at TEXT NOT NULL,
  note TEXT
);

CREATE TRIGGER bankroll_transactions_no_update BEFORE UPDATE ON bankroll_transactions
BEGIN SELECT RAISE(ABORT, 'bankroll_transactions are append-only'); END;
CREATE TRIGGER bankroll_transactions_no_delete BEFORE DELETE ON bankroll_transactions
BEGIN SELECT RAISE(ABORT, 'bankroll_transactions are append-only'); END;

CREATE TABLE bankroll_snapshots (
  date TEXT PRIMARY KEY,               -- local date
  balance INTEGER NOT NULL,
  taken_at TEXT NOT NULL
);

-- Auth ------------------------------------------------------------------------------------------

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  csrf TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  ip TEXT
);
