// PAPER: records the strategy's modelled fill as if it happened. No orders, no Kalshi account.
import type { DB } from '../db/db.ts';
import { currentBalance } from '../paper/bankroll.ts';
import type { ExecutionService, OpenResult, TradeDecision } from './ExecutionService.ts';
import { recordTrade } from './recordTrade.ts';

export class PaperExecutionService implements ExecutionService {
  readonly mode = 'PAPER' as const;
  private readonly db: DB;

  constructor(db: DB) {
    this.db = db;
  }

  // Synchronous core (also used directly by tests). Returns the trade id.
  record(d: TradeDecision, now: Date = new Date()): number {
    if (d.cost + d.estimatedFees > currentBalance(this.db)) throw new Error('Insufficient fake bankroll for this position');
    return recordTrade(this.db, d, { contracts: d.contracts, contractPrice: d.contractPrice, cost: d.cost, fees: d.estimatedFees },
      { mode: 'PAPER', kalshiOrderId: null, clientOrderId: null }, now);
  }

  async open(d: TradeDecision, now: Date = new Date()): Promise<OpenResult> {
    return { tradeId: this.record(d, now) };
  }
}
