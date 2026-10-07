// Trading kill switch. While paused the bot still ingests, predicts, logs and settles, but opens
// no new positions. Set by hand (cli: live pause/resume) or automatically on reconciliation
// mismatches and orders with unknown outcomes.
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import { deleteSetting, getSetting, setSetting } from '../db/settings.ts';

const KEY = 'trading_paused';

export interface PauseState {
  paused: boolean;
  reason: string | null;
  at: string | null;
}

export function pauseState(db: DB): PauseState {
  const raw = getSetting(db, KEY);
  if (!raw) return { paused: false, reason: null, at: null };
  const v = JSON.parse(raw) as { reason: string; at: string };
  return { paused: true, reason: v.reason, at: v.at };
}

export function pauseTrading(db: DB, reason: string): void {
  if (pauseState(db).paused) return; // keep the first reason
  setSetting(db, KEY, JSON.stringify({ reason, at: nowIso() }));
  console.error('[live] TRADING PAUSED: ' + reason);
}

export function resumeTrading(db: DB): void {
  deleteSetting(db, KEY);
}
