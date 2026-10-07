// Persists Kalshi data: cached series/event metadata, markets and snapshots.
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import type { FeeSchedule } from '../strategy/fees.ts';
import type { KalshiClient } from './KalshiClient.ts';
import type { EventInfo, Market, MarketResult, SeriesInfo } from './types.ts';

const EVENT_MAX_AGE_MS = 7 * 24 * 3600 * 1000; // categories don't change
const SERIES_MAX_AGE_MS = 20 * 3600 * 1000; // fee schedules can: refresh daily

type EventRow = { ticker: string; series_ticker: string; title: string; sub_title: string; category: string; fetched_at: string };
type SeriesRow = { ticker: string; title: string; category: string; fee_type: string; fee_multiplier: number; fetched_at: string };

export interface CachedEvent {
  ticker: string;
  seriesTicker: string;
  title: string;
  subTitle: string;
  category: string;
}

export interface CachedSeries {
  ticker: string;
  category: string;
  fee: FeeSchedule;
}

function fresh(fetchedAt: string, maxAgeMs: number, now: Date): boolean {
  return now.getTime() - Date.parse(fetchedAt) < maxAgeMs;
}

// onFetch is called with the running count of tickers fetched from Kalshi (cache misses).
export async function loadEvents(
  db: DB, client: KalshiClient, tickers: string[], now: Date, onError: (t: string, e: unknown) => void, onFetch?: (fetched: number) => void,
): Promise<Map<string, CachedEvent>> {
  let fetched = 0;
  const out = new Map<string, CachedEvent>();
  const get = db.prepare('SELECT * FROM kalshi_events WHERE ticker = ?');
  const put = db.prepare(`INSERT OR REPLACE INTO kalshi_events (ticker, series_ticker, title, sub_title, category, raw_json, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const t of tickers) {
    const row = get.get(t) as EventRow | undefined;
    if (row && fresh(row.fetched_at, EVENT_MAX_AGE_MS, now)) {
      out.set(t, { ticker: t, seriesTicker: row.series_ticker, title: row.title, subTitle: row.sub_title, category: row.category });
      continue;
    }
    try {
      onFetch?.(++fetched);
      const e: EventInfo = await client.getEvent(t);
      put.run(t, e.seriesTicker, e.title, e.subTitle, e.category, JSON.stringify(e.raw), nowIso(now));
      out.set(t, { ticker: t, seriesTicker: e.seriesTicker, title: e.title, subTitle: e.subTitle, category: e.category });
    } catch (err) {
      onError(t, err);
    }
  }
  return out;
}

export async function loadSeries(
  db: DB, client: KalshiClient, tickers: string[], now: Date, onError: (t: string, e: unknown) => void, onFetch?: (fetched: number) => void,
): Promise<Map<string, CachedSeries>> {
  let fetched = 0;
  const out = new Map<string, CachedSeries>();
  const get = db.prepare('SELECT * FROM kalshi_series WHERE ticker = ?');
  const put = db.prepare(`INSERT OR REPLACE INTO kalshi_series (ticker, title, category, fee_type, fee_multiplier, raw_json, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const t of tickers) {
    const row = get.get(t) as SeriesRow | undefined;
    if (row && fresh(row.fetched_at, SERIES_MAX_AGE_MS, now)) {
      out.set(t, { ticker: t, category: row.category, fee: { feeType: row.fee_type, multiplier: row.fee_multiplier } });
      continue;
    }
    try {
      onFetch?.(++fetched);
      const s: SeriesInfo = await client.getSeries(t);
      put.run(t, s.title, s.category, s.feeType, Number.isFinite(s.feeMultiplier) ? s.feeMultiplier : null, JSON.stringify(s.raw), nowIso(now));
      out.set(t, { ticker: t, category: s.category, fee: { feeType: s.feeType, multiplier: s.feeMultiplier } });
    } catch (err) {
      onError(t, err);
    }
  }
  return out;
}

export function upsertMarket(db: DB, m: Market, seriesTicker: string | null, now: Date): void {
  db.prepare(`INSERT INTO markets (ticker, event_ticker, series_ticker, title, yes_sub_title, rules_primary, rules_secondary,
      close_time, expected_expiration_time, first_seen_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ticker) DO UPDATE SET title = excluded.title, yes_sub_title = excluded.yes_sub_title,
      rules_primary = excluded.rules_primary, rules_secondary = excluded.rules_secondary,
      close_time = excluded.close_time, expected_expiration_time = excluded.expected_expiration_time,
      series_ticker = COALESCE(excluded.series_ticker, markets.series_ticker), updated_at = excluded.updated_at`)
    .run(m.ticker, m.eventTicker, seriesTicker, m.title, m.yesSubTitle, m.rulesPrimary, m.rulesSecondary,
      m.closeTime, m.expectedExpirationTime, nowIso(now), nowIso(now));
}

export function insertSnapshot(db: DB, m: Market, runId: string | null, now: Date): number {
  const r = db.prepare(`INSERT INTO market_snapshots (ticker, run_id, taken_at, status, yes_bid, yes_ask, no_bid, no_ask,
      yes_bid_size, yes_ask_size, last_price, volume_24h, volume, open_interest, close_time)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(m.ticker, runId, nowIso(now), m.status, m.yesBid, m.yesAsk, m.noBid, m.noAsk, m.yesBidSize, m.yesAskSize,
      m.lastPrice, m.volume24h, m.volume, m.openInterest, m.closeTime);
  return Number(r.lastInsertRowid);
}

export function recordResult(db: DB, r: MarketResult, now: Date): void {
  db.prepare(`INSERT OR REPLACE INTO market_results (ticker, status, result, settlement_value, settled_at, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(r.ticker, r.status, r.result, r.settlementValue, r.settledAt, nowIso(now));
}
