// Settles a paper trade from Kalshi's result. Only the resolution columns of the trade change;
// money moves through new ledger entries.
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import type { Settlement as KalshiSettlement } from '../kalshi/TradingClient.ts';
import type { MarketResult } from '../kalshi/types.ts';
import { TICKS_PER_DOLLAR } from '../money.ts';
import { BUST_REASON, isBust, postTransaction, stopExperiment } from './bankroll.ts';
import type { PaperTradeRow } from './trades.ts';

export type Settlement =
  | { kind: 'pending' }
  | { kind: 'settled'; status: 'won' | 'lost'; payout: number; pnl: number; settlementValue: number }
  | { kind: 'void'; refund: number };

export function computeSettlement(trade: PaperTradeRow, r: MarketResult): Settlement {
  if (!r.result) return { kind: 'pending' };
  const result = r.result.toLowerCase();
  if (result === 'void') return { kind: 'void', refund: trade.cost + trade.estimated_fees };
  if (result !== 'yes' && result !== 'no' && r.settlementValue === null) return { kind: 'pending' };
  const yesValue = r.settlementValue ?? (result === 'yes' ? TICKS_PER_DOLLAR : 0);
  const perContract = trade.direction === 'YES' ? yesValue : TICKS_PER_DOLLAR - yesValue;
  const payout = trade.contracts * perContract;
  const pnl = payout - trade.cost - trade.estimated_fees;
  return { kind: 'settled', status: payout > trade.cost + trade.estimated_fees ? 'won' : 'lost', payout, pnl, settlementValue: yesValue };
}

// Returns the settlement applied (or pending).
export function settleTrade(db: DB, trade: PaperTradeRow, r: MarketResult, now: Date = new Date()): Settlement {
  const s = computeSettlement(trade, r);
  if (s.kind === 'pending') return s;
  db.transaction(() => {
    if (s.kind === 'void') {
      db.prepare(`UPDATE paper_trades SET status = 'void', result = ?, payout = ?, actual_pnl = 0, resolved_at = ?
        WHERE id = ? AND status = 'open'`).run(r.result, s.refund, nowIso(now), trade.id);
      postTransaction(db, { tradeId: trade.id, kind: 'refund', amount: s.refund, note: 'market voided' }, now);
    } else {
      db.prepare(`UPDATE paper_trades SET status = ?, result = ?, settlement_value = ?, payout = ?, actual_pnl = ?, resolved_at = ?
        WHERE id = ? AND status = 'open'`).run(s.status, r.result, s.settlementValue, s.payout, s.pnl, nowIso(now), trade.id);
      if (s.payout > 0) postTransaction(db, { tradeId: trade.id, kind: 'payout', amount: s.payout, note: 'settled ' + r.result }, now);
    }
    if (isBust(db)) stopExperiment(db, BUST_REASON, now);
  })();
  return s;
}

// LIVE: settles from Kalshi's own settlement record, so payout and fees are the real amounts.
export function settleLiveTrade(db: DB, trade: PaperTradeRow, s: KalshiSettlement, now: Date = new Date()): { status: 'won' | 'lost'; pnl: number } {
  const pnl = s.revenue - s.fee - trade.cost - trade.estimated_fees;
  const status = s.revenue > 0 ? 'won' : 'lost';
  db.transaction(() => {
    db.prepare(`UPDATE paper_trades SET status = ?, result = ?, settlement_value = ?, payout = ?, actual_pnl = ?, resolved_at = ?
      WHERE id = ? AND status = 'open'`).run(status, s.marketResult, s.value, s.revenue, pnl, nowIso(now), trade.id);
    if (s.revenue > 0) postTransaction(db, { tradeId: trade.id, kind: 'payout', amount: s.revenue, note: 'Kalshi settlement ' + s.marketResult }, now);
    if (s.fee > 0) postTransaction(db, { tradeId: trade.id, kind: 'fee', amount: -s.fee, note: 'Kalshi settlement fee' }, now);
    if (isBust(db)) stopExperiment(db, BUST_REASON, now);
  })();
  return { status, pnl };
}
