// The tiered bet-size rule. Bet size only grows 10x once the bankroll reaches 2x the new bet's
// tier start:  <$20 -> $1,  $20-199 -> $10,  $200-1,999 -> $100,  $2,000-19,999 -> $1,000, ...
// i.e. from $20 up, the largest power of ten <= bankroll / 2. Tiers drop when the bankroll drops.
import { TICKS_PER_DOLLAR } from '../money.ts';

const ONE = TICKS_PER_DOLLAR;
const FIRST_STEP = 20 * ONE;

export interface Tier {
  tierBet: number; // ticks
  bet: number; // min(tierBet, bankroll), 0 if bankroll <= 0
  tierFloor: number; // bankroll at which this tier starts (0 for the bottom tier)
  nextThreshold: number; // bankroll at which the bet grows 10x
}

export function tierFor(bankroll: number): Tier {
  let tierBet = ONE;
  let tierFloor = 0;
  if (bankroll >= FIRST_STEP) {
    tierBet = 10 * ONE;
    while (tierBet * 10 * 2 <= bankroll) tierBet *= 10;
    tierFloor = tierBet * 2;
  }
  const nextThreshold = tierBet === ONE ? FIRST_STEP : tierBet * 10 * 2;
  return { tierBet, bet: bankroll > 0 ? Math.min(tierBet, bankroll) : 0, tierFloor, nextThreshold };
}
