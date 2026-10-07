// Ranking and trade thresholds for scored candidates.
import type { Config } from '../config/config.ts';
import type { Direction } from './ev.ts';

export interface Scored {
  ticker: string;
  direction: Direction;
  edgePts: number; // model - market, percentage points (positive favours YES)
  confidence: number;
  ev: number;
  evPerDollar: number;
}

// Model minus market in percentage points. Rounded so float error doesn't push an exact edge under
// a threshold: (0.38 - 0.33) * 100 is 4.999999999999999 unrounded.
export function edgePoints(modelProbability: number, marketProbability: number): number {
  return Math.round((modelProbability - marketProbability) * 100 * 1e6) / 1e6;
}

// Largest expected value in dollars after fees first; ties broken by absolute edge. Dollars, not
// EV per dollar: the bet size is fixed per tier, and per-dollar ranking rewards positions that are
// tiny only because little size was offered at the quote.
export function compareCandidates(a: Scored, b: Scored): number {
  return b.ev - a.ev || Math.abs(b.edgePts) - Math.abs(a.edgePts) || a.ticker.localeCompare(b.ticker);
}

// Why a scored candidate does not qualify for a trade, or null if it does.
export function disqualification(c: Scored, rules: Config['strategy']): string | null {
  if (c.ev <= 0) return 'EV after fees is not positive';
  const directional = c.direction === 'YES' ? c.edgePts : -c.edgePts;
  if (directional <= 0) return 'edge points the other way';
  if (c.evPerDollar < rules.minEvPerDollar) return 'EV per dollar below ' + rules.minEvPerDollar;
  if (Math.abs(c.edgePts) < rules.minEdgePts) return 'edge below ' + rules.minEdgePts + ' pts';
  if (c.confidence < rules.minConfidence) return 'confidence below ' + rules.minConfidence;
  return null;
}
