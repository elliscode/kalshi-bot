// Money and prices are integer "ticks": 1 tick = $0.0001, so $1.00 = 10000 ticks. This covers
// Kalshi's sub-penny price levels exactly and keeps floating-point dollars out of the database.
export const TICKS_PER_DOLLAR = 10000;
export const TICKS_PER_CENT = 100;

export function dollarsToTicks(dollars: number): number {
  return Math.round(dollars * TICKS_PER_DOLLAR);
}

// Parses Kalshi's decimal dollar strings ("0.4500") into ticks. Empty/missing -> null.
export function parseDollars(s: string | number | null | undefined): number | null {
  if (s === null || s === undefined || s === '') return null;
  const n = typeof s === 'number' ? s : Number(s);
  return Number.isFinite(n) ? Math.round(n * TICKS_PER_DOLLAR) : null;
}

// Parses Kalshi's fixed-point count strings ("28.00"). Empty/missing -> 0.
export function parseFp(s: string | number | null | undefined): number {
  if (s === null || s === undefined || s === '') return 0;
  const n = typeof s === 'number' ? s : Number(s);
  return Number.isFinite(n) ? n : 0;
}

export function ticksToDollars(ticks: number): number {
  return ticks / TICKS_PER_DOLLAR;
}

// "$1.23" (or "-$1.23"). Sub-cent amounts show 4 decimals.
export function formatDollars(ticks: number): string {
  const sign = ticks < 0 ? '-' : '';
  const abs = Math.abs(ticks);
  const decimals = abs % TICKS_PER_CENT === 0 ? 2 : 4;
  return sign + '$' + (abs / TICKS_PER_DOLLAR).toFixed(decimals);
}

export function formatPct(p: number | null | undefined, digits = 0): string {
  return p === null || p === undefined ? '-' : (p * 100).toFixed(digits) + '%';
}
