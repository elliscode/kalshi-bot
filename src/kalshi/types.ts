// Kalshi public API shapes (only the fields this app uses) and the normalized forms the rest of
// the app works with. Prices are ticks (see src/money.ts).

export interface RawMarket {
  ticker: string;
  event_ticker: string;
  title: string;
  yes_sub_title?: string;
  status: string;
  market_type?: string;
  close_time?: string;
  expected_expiration_time?: string;
  rules_primary?: string;
  rules_secondary?: string;
  yes_bid_dollars?: string;
  yes_ask_dollars?: string;
  no_bid_dollars?: string;
  no_ask_dollars?: string;
  yes_bid_size_fp?: string;
  yes_ask_size_fp?: string;
  last_price_dollars?: string;
  volume_fp?: string;
  volume_24h_fp?: string;
  open_interest_fp?: string;
  result?: string;
  settlement_value_dollars?: string;
  settlement_ts?: string;
  exchange_index?: number; // Kalshi shard the market trades on; cash is held per shard
}

export interface RawEvent {
  event_ticker: string;
  series_ticker: string;
  title?: string;
  sub_title?: string;
  category?: string;
}

export interface RawSeries {
  ticker: string;
  title?: string;
  category?: string;
  fee_type?: string;
  fee_multiplier?: number;
}

export interface Market {
  ticker: string;
  eventTicker: string;
  title: string;
  yesSubTitle: string;
  status: string;
  marketType: string;
  closeTime: string | null;
  expectedExpirationTime: string | null;
  rulesPrimary: string;
  rulesSecondary: string;
  yesBid: number | null;
  yesAsk: number | null;
  noBid: number | null;
  noAsk: number | null;
  yesBidSize: number;
  yesAskSize: number;
  lastPrice: number | null;
  volume: number;
  volume24h: number;
  openInterest: number;
  exchangeIndex: number; // Kalshi shard (exchange_index); orders draw only on that shard's cash
  raw: RawMarket;
}

export interface EventInfo {
  ticker: string;
  seriesTicker: string;
  title: string;
  subTitle: string;
  category: string;
  raw: RawEvent;
}

export interface SeriesInfo {
  ticker: string;
  title: string;
  category: string;
  feeType: string;
  feeMultiplier: number;
  raw: RawSeries;
}

// One resting bid level: price in ticks, size in contracts.
export interface Level {
  price: number;
  size: number;
}

export interface Orderbook {
  yesBids: Level[]; // best (highest) first
  noBids: Level[]; // best (highest) first
  raw: unknown;
}

export interface MarketResult {
  ticker: string;
  status: string;
  result: string; // '' while unresolved
  settlementValue: number | null; // ticks per YES contract
  settledAt: string | null;
  raw: RawMarket;
}
