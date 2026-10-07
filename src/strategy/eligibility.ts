// Deterministic market eligibility. Returns why a market is ineligible, or null if it's eligible.
import type { Config } from '../config/config.ts';
import type { Market } from '../kalshi/types.ts';
import { dollarsToTicks, TICKS_PER_DOLLAR } from '../money.ts';
import { isSupportedFeeSchedule, type FeeSchedule } from './fees.ts';

export interface EligibilityContext {
  minClose: Date;
  maxClose: Date;
  feeSchedule: FeeSchedule | null;
  rules: Config['eligibility'];
}

export function ineligibleReason(m: Market, ctx: EligibilityContext): string | null {
  if (m.status !== 'active') return 'status ' + m.status;
  if (m.marketType !== 'binary') return 'not a binary market';
  const close = m.closeTime ? Date.parse(m.closeTime) : NaN;
  if (Number.isNaN(close)) return 'no close time';
  if (close < ctx.minClose.getTime()) return 'closes too soon';
  if (close > ctx.maxClose.getTime()) return 'closes too late';
  if (m.yesBid === null || m.yesBid <= 0 || m.yesAsk === null || m.yesAsk >= TICKS_PER_DOLLAR || m.yesAsk <= 0) {
    return 'no two-sided quote';
  }
  if (m.yesAsk < m.yesBid) return 'crossed quote';
  if (m.yesAsk - m.yesBid > dollarsToTicks(ctx.rules.maxSpread)) return 'spread too wide';
  if (m.yesAsk < dollarsToTicks(ctx.rules.minYesAsk)) return 'price too close to 0';
  if (m.yesAsk > dollarsToTicks(ctx.rules.maxYesAsk)) return 'price too close to 100';
  if (m.volume24h < ctx.rules.minVolume24h) return 'too little 24h volume';
  if (m.yesAskSize <= 0 && m.yesBidSize <= 0) return 'no size at the quote';
  if (!isSupportedFeeSchedule(ctx.feeSchedule)) return 'unknown fee schedule';
  return null;
}
