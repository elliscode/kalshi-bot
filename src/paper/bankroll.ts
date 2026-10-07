// The fake bankroll: an append-only transaction ledger. The balance is the last balance_after.
import type { Config } from '../config/config.ts';
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import { dollarsToTicks, TICKS_PER_DOLLAR } from '../money.ts';
import { daysBetween, localDate } from '../time.ts';

export interface Experiment {
  id: number;
  started_at: string;
  start_date: string;
  starting_bankroll: number;
  stopped_at: string | null;
  stop_reason: string | null;
  mode: 'PAPER' | 'LIVE';
  kalshi_environment: string | null;
}

export type TxKind = 'start' | 'stake' | 'fee' | 'payout' | 'refund';

export function getExperiment(db: DB): Experiment | null {
  return (db.prepare('SELECT * FROM experiment WHERE id = 1').get() as Experiment | undefined) ?? null;
}

// Creates the experiment (day 1 = today) and its starting deposit, once.
export function ensureExperiment(db: DB, cfg: Config, now: Date = new Date()): Experiment {
  const existing = getExperiment(db);
  if (existing) return existing;
  const start = dollarsToTicks(cfg.experiment.startingBankrollDollars);
  db.transaction(() => {
    db.prepare(`INSERT INTO experiment (id, started_at, start_date, starting_bankroll, mode, kalshi_environment)
      VALUES (1, ?, ?, ?, ?, ?)`).run(nowIso(now), localDate(now, cfg.timezone), start, cfg.mode,
      cfg.mode === 'LIVE' ? cfg.kalshi.environment : null);
    postTransaction(db, { kind: 'start', amount: start, note: 'starting bankroll (fake money)' }, now);
  })();
  return getExperiment(db)!;
}

// The experiment stops when the bankroll is below $1 (the smallest bet) and no open position is
// left that could still pay out.
export const MIN_BANKROLL = TICKS_PER_DOLLAR;
export const BUST_REASON = 'bankroll below $1';

export function isBust(db: DB): boolean {
  const open = db.prepare("SELECT COUNT(*) AS n FROM paper_trades WHERE status = 'open'").get() as { n: number };
  return currentBalance(db) < MIN_BANKROLL && open.n === 0;
}

export function currentBalance(db: DB): number {
  const row = db.prepare('SELECT balance_after FROM bankroll_transactions ORDER BY id DESC LIMIT 1').get() as
    { balance_after: number } | undefined;
  return row?.balance_after ?? 0;
}

// Call inside a transaction when posting several related entries.
export function postTransaction(
  db: DB,
  tx: { tradeId?: number | null; kind: TxKind; amount: number; note?: string },
  now: Date = new Date(),
): number {
  const balance = currentBalance(db) + tx.amount;
  db.prepare(`INSERT INTO bankroll_transactions (trade_id, kind, amount, balance_after, at, note)
    VALUES (?, ?, ?, ?, ?, ?)`).run(tx.tradeId ?? null, tx.kind, tx.amount, balance, nowIso(now), tx.note ?? null);
  return balance;
}

// Day number (1-based) of the experiment on `now`'s local date.
export function experimentDay(exp: Experiment, now: Date, timezone: string): number {
  return daysBetween(exp.start_date, localDate(now, timezone)) + 1;
}

export function stopExperiment(db: DB, reason: string, now: Date = new Date()): void {
  db.prepare('UPDATE experiment SET stopped_at = ?, stop_reason = ? WHERE id = 1 AND stopped_at IS NULL')
    .run(nowIso(now), reason);
}

export function snapshotBankroll(db: DB, timezone: string, now: Date = new Date()): void {
  db.prepare('INSERT OR REPLACE INTO bankroll_snapshots (date, balance, taken_at) VALUES (?, ?, ?)')
    .run(localDate(now, timezone), currentBalance(db), nowIso(now));
}
