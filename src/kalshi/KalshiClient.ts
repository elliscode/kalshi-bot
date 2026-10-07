// Everything the app needs from Kalshi. Only implementations of this interface know endpoint
// details, so an API change touches one file.
import type { EventInfo, Market, MarketResult, Orderbook, SeriesInfo } from './types.ts';

export interface KalshiClient {
  // Open markets closing between the two times (multi-leg combo markets excluded).
  listOpenMarketsClosingBetween(minClose: Date, maxClose: Date): Promise<Market[]>;
  getEvent(eventTicker: string): Promise<EventInfo>;
  getSeries(seriesTicker: string): Promise<SeriesInfo>;
  // Current state of specific markets (snapshots and settlement).
  getMarkets(tickers: string[]): Promise<Market[]>;
  getMarketResults(tickers: string[]): Promise<MarketResult[]>;
  getOrderbook(ticker: string): Promise<Orderbook>;
}
