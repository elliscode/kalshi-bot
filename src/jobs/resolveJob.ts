// Settles the open paper trade and records outcomes for every market the model predicted (for
// calibration). Runs on its own schedule, independent of the daily run.
import type { Config } from '../config/config.ts';
import type { DB } from '../db/db.ts';
import type { KalshiClient } from '../kalshi/KalshiClient.ts';
import { recordResult } from '../kalshi/store.ts';
import { formatDollars } from '../money.ts';
import { snapshotBankroll } from '../paper/bankroll.ts';
import type { KalshiTradingClient } from '../kalshi/TradingClient.ts';
import { settleLiveTrade, settleTrade } from '../paper/resolution.ts';
import { openTrades } from '../paper/trades.ts';

const STALE_AFTER_MS = 48 * 3600 * 1000;

export interface ResolveSummary {
  tradesSettled: string[];
  resultsRecorded: number;
  pendingChecked: number;
}

export interface ResolveOptions {
  log?: (m: string) => void;
  now?: Date;
  // LIVE: settles live trades from Kalshi's settlement records (real payout and fees).
  trading?: KalshiTradingClient | null;
}

export async function runResolve(db: DB, cfg: Config, kalshi: KalshiClient, opts: ResolveOptions = {}): Promise<ResolveSummary> {
  const log = opts.log ?? console.log;
  const now = opts.now ?? new Date();
  const summary: ResolveSummary = { tradesSettled: [], resultsRecorded: 0, pendingChecked: 0 };

  // Predicted markets whose close time has passed and that have no recorded result yet.
  const pending = (db.prepare(`
    SELECT DISTINCT p.ticker FROM predictions p
    JOIN markets m ON m.ticker = p.ticker
    LEFT JOIN market_results r ON r.ticker = p.ticker
    WHERE r.ticker IS NULL AND m.close_time <= ?`).all(now.toISOString()) as { ticker: string }[]).map((r) => r.ticker);

  const open = openTrades(db);
  const tickers = [...new Set([...pending, ...open.map((t) => t.ticker)])];
  summary.pendingChecked = tickers.length;
  if (!tickers.length) {
    snapshotBankroll(db, cfg.timezone, now);
    return summary;
  }

  const results = await kalshi.getMarketResults(tickers);
  for (const r of results) {
    if (!r.result) continue;
    recordResult(db, r, now);
    summary.resultsRecorded++;
  }

  for (const trade of open) {
    const r = results.find((x) => x.ticker === trade.ticker);
    let settled = false;
    if (trade.mode === 'LIVE') {
      if (!opts.trading) {
        log('[resolve] trade #' + trade.id + ' is LIVE but no Kalshi trading client is configured; skipping');
        continue;
      }
      const s = (await opts.trading.getSettlements({ ticker: trade.ticker })).find((x) => x.ticker === trade.ticker);
      if (s) {
        settled = true;
        const out = settleLiveTrade(db, trade, s, now);
        summary.tradesSettled.push(trade.ticker + ' ' + out.status + ' ' + formatDollars(out.pnl));
        log('[resolve] LIVE trade #' + trade.id + ' ' + trade.ticker + ' settled ' + s.marketResult + ': ' + out.status +
          ', revenue ' + formatDollars(s.revenue) + ', P/L ' + formatDollars(out.pnl));
      }
    } else if (r) {
      const s = settleTrade(db, trade, r, now);
      if (s.kind === 'settled') {
        settled = true;
        summary.tradesSettled.push(trade.ticker + ' ' + s.status + ' ' + formatDollars(s.pnl));
        log('[resolve] trade #' + trade.id + ' ' + trade.ticker + ' settled ' + r.result + ': ' + s.status + ', P/L ' + formatDollars(s.pnl));
      } else if (s.kind === 'void') {
        settled = true;
        summary.tradesSettled.push(trade.ticker + ' void');
        log('[resolve] trade #' + trade.id + ' ' + trade.ticker + ' voided, refunded ' + formatDollars(s.refund));
      }
    }
    const due = trade.expected_resolution_at ?? trade.close_time;
    if (!settled && due && now.getTime() - Date.parse(due) > STALE_AFTER_MS && !trade.stale) {
      db.prepare('UPDATE paper_trades SET stale = 1 WHERE id = ?').run(trade.id);
      log('[resolve] trade #' + trade.id + ' ' + trade.ticker + ' still unsettled 48h after expected resolution: flagged stale');
    }
  }
  if (summary.resultsRecorded) log('[resolve] recorded ' + summary.resultsRecorded + ' market results');
  snapshotBankroll(db, cfg.timezone, now);
  return summary;
}
