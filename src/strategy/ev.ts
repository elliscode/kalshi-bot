// Deterministic contract sizing and expected value, always after fees.
import { TICKS_PER_DOLLAR } from '../money.ts';
import type { Level, Market, Orderbook } from '../kalshi/types.ts';
import { takerFee, type FeeSchedule, type Fill } from './fees.ts';

export type Direction = 'YES' | 'NO';

export interface Position {
  direction: Direction;
  contracts: number;
  fills: Fill[];
  avgPrice: number; // ticks, rounded
  cost: number; // sum of contracts x price, ticks
  fee: number; // ticks
  payout: number; // gross payout if this side wins, ticks
  ev: number; // expected value after fees, ticks
  evPerDollar: number; // ev / (cost + fee)
}

// Probability (0..1) that this direction wins, given P(YES).
export function winProbability(direction: Direction, pYes: number): number {
  return direction === 'YES' ? pYes : 1 - pYes;
}

export function marketProbability(m: Pick<Market, 'yesBid' | 'yesAsk'>): number | null {
  if (m.yesBid === null || m.yesAsk === null) return null;
  return (m.yesBid + m.yesAsk) / 2 / TICKS_PER_DOLLAR;
}

// Ask prices for buying `direction`, cheapest first, from an order book of bids. Buying YES at p
// matches a NO bid at 1 - p, and vice versa.
export function askLevels(direction: Direction, book: Orderbook): Level[] {
  const opposite = direction === 'YES' ? book.noBids : book.yesBids;
  return opposite
    .map((l) => ({ price: TICKS_PER_DOLLAR - l.price, size: Math.floor(l.size) }))
    .filter((l) => l.price > 0 && l.price < TICKS_PER_DOLLAR && l.size > 0)
    .sort((a, b) => a.price - b.price);
}

// Fills as many contracts as fit in `budget` (cost + fee), walking ask levels cheapest first.
export function fillWithinBudget(levels: Level[], budget: number, schedule: FeeSchedule): Fill[] {
  const fills: Fill[] = [];
  let cost = 0;
  for (const level of levels) {
    const maxHere = Math.min(level.size, Math.floor((budget - cost) / level.price));
    let take = maxHere;
    while (take > 0 && cost + take * level.price + takerFee([...fills, { price: level.price, contracts: take }], schedule) > budget) {
      take--;
    }
    if (take <= 0) break;
    fills.push({ price: level.price, contracts: take });
    cost += take * level.price;
    if (take < level.size) break; // budget exhausted at this level
  }
  return fills;
}

export function positionFromFills(direction: Direction, fills: Fill[], pYes: number, schedule: FeeSchedule): Position | null {
  const contracts = fills.reduce((s, f) => s + f.contracts, 0);
  if (contracts <= 0) return null;
  const cost = fills.reduce((s, f) => s + f.contracts * f.price, 0);
  const fee = takerFee(fills, schedule);
  const payout = contracts * TICKS_PER_DOLLAR;
  const ev = Math.round(winProbability(direction, pYes) * payout - cost - fee);
  return {
    direction,
    contracts,
    fills,
    avgPrice: Math.round(cost / contracts),
    cost,
    fee,
    payout,
    ev,
    evPerDollar: ev / (cost + fee),
  };
}

// Scores one direction at the quoted top-of-book price and size.
export function scoreAtQuote(
  direction: Direction,
  price: number | null,
  sizeAvailable: number,
  pYes: number,
  budget: number,
  schedule: FeeSchedule,
): Position | null {
  if (price === null || price <= 0 || price >= TICKS_PER_DOLLAR) return null;
  const fills = fillWithinBudget([{ price, size: Math.floor(sizeAvailable) }], budget, schedule);
  return positionFromFills(direction, fills, pYes, schedule);
}

// Best direction for a market from its quote. NO is bought at the NO ask, whose size is the YES
// bid size (they are the same resting orders).
export function bestPosition(m: Market, pYes: number, budget: number, schedule: FeeSchedule): Position | null {
  const yes = scoreAtQuote('YES', m.yesAsk, m.yesAskSize, pYes, budget, schedule);
  const noAsk = m.noAsk ?? (m.yesBid !== null ? TICKS_PER_DOLLAR - m.yesBid : null);
  const no = scoreAtQuote('NO', noAsk, m.yesBidSize, pYes, budget, schedule);
  if (!yes) return no;
  if (!no) return yes;
  return no.ev > yes.ev ? no : yes;
}
