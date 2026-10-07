// LIVE: checks the experiment's books against the real Kalshi account and pauses trading on any
// mismatch. Runs after every resolve.
//
// - Kalshi's cash must cover the experiment ledger's cash. More is fine (the account may hold
//   money outside the experiment; bets are sized from the ledger, never the account).
// - Every open LIVE trade must show on Kalshi as the same position (NO = negative), unless Kalshi
//   has already settled it and the resolve job hasn't caught up yet.
// - Kalshi must not hold positions the experiment doesn't know about (e.g. an unrecorded order).
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import { getSetting, setSetting } from '../db/settings.ts';
import type { KalshiTradingClient } from '../kalshi/TradingClient.ts';
import { pauseTrading } from '../live/killSwitch.ts';
import { formatDollars, TICKS_PER_CENT } from '../money.ts';
import { currentBalance } from '../paper/bankroll.ts';
import { openTrades } from '../paper/trades.ts';

const LAST_KEY = 'last_reconcile';

export interface ReconcileResult {
  ok: boolean;
  at: string;
  kalshiBalance: number;
  ledgerBalance: number;
  problems: string[];
  notes: string[];
}

export async function runReconcile(db: DB, trading: KalshiTradingClient, log: (m: string) => void = console.log): Promise<ReconcileResult> {
  const problems: string[] = [];
  const notes: string[] = [];
  const kalshiBalance = await trading.getBalance();
  const ledgerBalance = currentBalance(db);
  if (kalshiBalance + TICKS_PER_CENT < ledgerBalance) {
    problems.push('Kalshi cash ' + formatDollars(kalshiBalance) + ' is below the experiment ledger ' + formatDollars(ledgerBalance));
  }

  const positions = await trading.getPositions();
  const byTicker = new Map(positions.map((p) => [p.ticker, p.position]));
  const live = openTrades(db).filter((t) => t.mode === 'LIVE');
  for (const t of live) {
    const expected = t.direction === 'YES' ? t.contracts : -t.contracts;
    const actual = byTicker.get(t.ticker);
    if (actual === undefined) {
      const settled = (await trading.getSettlements({ ticker: t.ticker })).some((s) => s.ticker === t.ticker);
      if (settled) notes.push(t.ticker + ' settled on Kalshi; waiting for the resolve job');
      else problems.push('open trade #' + t.id + ' ' + t.ticker + ' (' + expected + ') has no Kalshi position');
    } else if (Math.round(actual) !== expected) {
      problems.push('trade #' + t.id + ' ' + t.ticker + ': ledger ' + expected + ' contracts, Kalshi ' + actual);
    }
  }
  const known = new Set(live.map((t) => t.ticker));
  for (const p of positions) {
    if (!known.has(p.ticker)) problems.push('Kalshi holds ' + p.position + ' in ' + p.ticker + ', which the experiment has no record of');
  }

  const result: ReconcileResult = { ok: problems.length === 0, at: nowIso(), kalshiBalance, ledgerBalance, problems, notes };
  setSetting(db, LAST_KEY, JSON.stringify(result));
  if (problems.length) {
    pauseTrading(db, 'reconciliation mismatch: ' + problems.join('; '));
    log('[reconcile] MISMATCH, trading paused: ' + problems.join('; '));
  } else {
    log('[reconcile] ok: Kalshi cash ' + formatDollars(kalshiBalance) + ', ledger ' + formatDollars(ledgerBalance) +
      ', ' + live.length + ' open live position(s)' + (notes.length ? ' (' + notes.join('; ') + ')' : ''));
  }
  return result;
}

export function lastReconcile(db: DB): ReconcileResult | null {
  const raw = getSetting(db, LAST_KEY);
  return raw ? (JSON.parse(raw) as ReconcileResult) : null;
}
