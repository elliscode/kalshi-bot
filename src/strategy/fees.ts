// Kalshi trading fees. The only place fee math lives: EV, eligibility and paper P/L all call this.
//
// General (taker) schedule: fee = ceil_to_cent(0.07 x multiplier x sum(C x P x (1 - P))) over the
// fills of one order, where P is the fill price in dollars. The multiplier comes from the series
// (`fee_multiplier`). Verify against Kalshi's current fee schedule if Kalshi changes it:
// https://kalshi.com/docs/kalshi-fee-schedule.pdf
import { TICKS_PER_CENT, TICKS_PER_DOLLAR } from '../money.ts';

export interface FeeSchedule {
  feeType: string;
  multiplier: number;
}

export interface Fill {
  price: number; // ticks
  contracts: number; // whole contracts
}

// Fee types whose taker fee follows the quadratic formula above. Anything else is treated as
// unknown, and those markets are ineligible rather than guessed at.
const QUADRATIC_TYPES = new Set(['quadratic', 'quadratic_with_maker_fees']);
const RATE_PERCENT = 7n;
const MULTIPLIER_SCALE = 10000;

export function isSupportedFeeSchedule(s: FeeSchedule | null | undefined): s is FeeSchedule {
  return !!s && QUADRATIC_TYPES.has(s.feeType) && Number.isFinite(s.multiplier) && s.multiplier >= 0;
}

export function takerFee(fills: Fill[], schedule: FeeSchedule): number {
  if (!isSupportedFeeSchedule(schedule)) throw new Error('Unsupported fee schedule ' + JSON.stringify(schedule));
  const D = BigInt(TICKS_PER_DOLLAR);
  let sum = 0n; // sum of C x p x (1 - p), in ticks^2
  for (const f of fills) {
    if (f.contracts <= 0) continue;
    sum += BigInt(f.contracts) * BigInt(f.price) * (D - BigInt(f.price));
  }
  if (sum === 0n) return 0;
  const m = BigInt(Math.round(schedule.multiplier * MULTIPLIER_SCALE));
  // fee in ticks = 0.07 x (m / scale) x sum / D. Rounded up to whole cents:
  //   cents = ceil(7 x m x sum / (100 x scale x D x ticksPerCent))
  const num = RATE_PERCENT * m * sum;
  const den = 100n * BigInt(MULTIPLIER_SCALE) * D * BigInt(TICKS_PER_CENT);
  const cents = (num + den - 1n) / den;
  return Number(cents) * TICKS_PER_CENT;
}

export function feeAtPrice(contracts: number, price: number, schedule: FeeSchedule): number {
  return takerFee([{ price, contracts }], schedule);
}
