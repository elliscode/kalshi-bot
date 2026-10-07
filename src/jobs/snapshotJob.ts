// Hourly price snapshots of every open position's market, for their price history.
import type { DB } from '../db/db.ts';
import type { KalshiClient } from '../kalshi/KalshiClient.ts';
import { insertSnapshot } from '../kalshi/store.ts';
import { openTrades } from '../paper/trades.ts';

export async function runSnapshot(db: DB, kalshi: KalshiClient, now: Date = new Date()): Promise<number> {
  const tickers = [...new Set(openTrades(db).map((t) => t.ticker))];
  if (!tickers.length) return 0;
  const markets = await kalshi.getMarkets(tickers);
  for (const m of markets) insertSnapshot(db, m, null, now);
  return markets.length;
}
