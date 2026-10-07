// LIVE: places a real Kalshi order for the strategy's decision and records what actually filled.
//
// - Bet size is still the tier rule; it is re-checked here independently as a backstop.
// - Orders are immediate-or-cancel limit orders at the worst price the EV calculation accepted,
//   so a fill can never be worse than what the strategy assumed. Unfilled size is cancelled.
// - Order POSTs are never retried. An order whose outcome is unknown is looked up through fills;
//   if it still can't be determined, trading is paused for a human to check.
import crypto from 'node:crypto';
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import type { KalshiTradingClient, OrderResult } from '../kalshi/TradingClient.ts';
import { OrderRejectedError } from '../kalshi/TradingClient.ts';
import { pauseState, pauseTrading } from '../live/killSwitch.ts';
import { formatDollars, TICKS_PER_DOLLAR } from '../money.ts';
import { currentBalance } from '../paper/bankroll.ts';
import { tierFor } from '../strategy/sizing.ts';
import { sleep } from '../time.ts';
import type { ExecutionService, OpenResult, TradeDecision } from './ExecutionService.ts';
import { recordTrade, type ActualFill } from './recordTrade.ts';

export interface LiveOptions {
  fillLookupRetries?: number;
  retryDelayMs?: number;
}

export class LiveExecutionService implements ExecutionService {
  readonly mode = 'LIVE' as const;
  private readonly db: DB;
  private readonly client: KalshiTradingClient;
  private readonly retries: number;
  private readonly delayMs: number;

  constructor(db: DB, client: KalshiTradingClient, opts: LiveOptions = {}) {
    this.db = db;
    this.client = client;
    this.retries = opts.fillLookupRetries ?? 3;
    this.delayMs = opts.retryDelayMs ?? 1000;
  }

  shardBalances(): Promise<Map<number, number>> {
    return this.client.getShardBalances();
  }

  async open(d: TradeDecision, now: Date = new Date()): Promise<OpenResult> {
    const pause = pauseState(this.db);
    if (pause.paused) return { tradeId: null, reason: 'trading paused: ' + pause.reason, tryNext: false };

    // Backstop: recompute the tier bet from the experiment's own ledger (never the whole Kalshi
    // account). An oversized order means a bug upstream, so fail loudly.
    const total = d.cost + d.estimatedFees;
    const tier = tierFor(currentBalance(this.db));
    if (total > tier.bet) {
      throw new Error('Order ' + formatDollars(total) + ' exceeds the tier bet ' + formatDollars(tier.bet) + '; refusing to trade');
    }

    // Cash is held per shard and an order only draws on its market's shard.
    const shardCash = (await this.client.getShardBalances()).get(d.exchangeIndex) ?? 0;
    if (shardCash < total) {
      return { tradeId: null, reason: 'Kalshi shard ' + d.exchangeIndex + ' has ' + formatDollars(shardCash) + ', below the order ' + formatDollars(total), tryNext: true };
    }
    const held = (await this.client.getPositions()).find((p) => p.ticker === d.ticker);
    if (held) return { tradeId: null, reason: 'Kalshi already shows a position in ' + d.ticker, tryNext: true };

    // Single YES book: YES = bid at the YES price; NO = ask at 1 - NO price.
    const side = d.direction === 'YES' ? 'bid' : 'ask';
    const yesPrice = d.direction === 'YES' ? d.limitPrice : TICKS_PER_DOLLAR - d.limitPrice;
    const clientOrderId = crypto.randomUUID();
    const request = { ticker: d.ticker, side, count: d.contracts, yesPrice, clientOrderId } as const;
    const submittedAt = new Date();
    this.db.prepare(`INSERT INTO live_orders (run_id, client_order_id, ticker, direction, book_side, count, limit_yes_price, status,
        request_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'submitting', ?, ?, ?)`)
      .run(d.runId, clientOrderId, d.ticker, d.direction, side, d.contracts, yesPrice, JSON.stringify(request), nowIso(), nowIso());
    const update = (fields: Record<string, unknown>) => {
      const keys = Object.keys(fields);
      this.db.prepare('UPDATE live_orders SET ' + keys.map((k) => k + ' = @' + k).join(', ') + ', updated_at = @updated_at WHERE client_order_id = @id')
        .run({ ...fields, updated_at: nowIso(), id: clientOrderId });
    };

    let result: OrderResult;
    try {
      result = await this.client.createOrder(request);
    } catch (err) {
      if (err instanceof OrderRejectedError) {
        update({ status: 'rejected', error: err.message });
        return { tradeId: null, reason: 'order rejected: ' + err.message, tryNext: true };
      }
      // Unknown outcome: look for fills instead of retrying.
      const message = err instanceof Error ? err.message : String(err);
      update({ status: 'unknown', error: message });
      await sleep(this.delayMs);
      const fills = (await this.client.getFills({ ticker: d.ticker, minTs: new Date(submittedAt.getTime() - 5000) }))
        .filter((f) => f.outcomeSide === (d.direction === 'YES' ? 'yes' : 'no'));
      if (fills.length) {
        const fill = this.aggregate(d, fills);
        const tradeId = recordTrade(this.db, d, fill, { mode: 'LIVE', kalshiOrderId: fills[0].orderId || null, clientOrderId }, now);
        update({ status: 'reconciled', kalshi_order_id: fills[0].orderId, fill_count: fill.contracts, trade_id: tradeId });
        return { tradeId };
      }
      pauseTrading(this.db, 'order ' + clientOrderId + ' (' + d.ticker + ') outcome unknown: ' + message + '. Check Kalshi, then run: node src/cli.ts live resume');
      return { tradeId: null, reason: 'order outcome unknown; trading paused', tryNext: false };
    }

    update({ kalshi_order_id: result.orderId, fill_count: Math.round(result.fillCount), response_json: JSON.stringify(result.raw) });
    if (result.fillCount <= 0) {
      update({ status: 'unfilled' });
      return { tradeId: null, reason: 'order not filled (price moved)', tryNext: true };
    }

    const fill = await this.actualFill(d, result);
    if (!fill) return { tradeId: null, reason: 'fills reported the wrong side; trading paused', tryNext: false };
    const tradeId = recordTrade(this.db, d, fill, { mode: 'LIVE', kalshiOrderId: result.orderId, clientOrderId }, now);
    update({ status: fill.contracts < d.contracts ? 'partial' : 'filled', trade_id: tradeId });
    return { tradeId };
  }

  // Exact prices and fees from Kalshi's fills; falls back to the order's averages if the fills
  // aren't visible yet. Returns null (and pauses) if the fills are on the unexpected side.
  private async actualFill(d: TradeDecision, result: OrderResult): Promise<ActualFill | null> {
    for (let i = 0; i <= this.retries; i++) {
      const fills = await this.client.getFills({ orderId: result.orderId });
      if (fills.length) {
        const expected = d.direction === 'YES' ? 'yes' : 'no';
        if (fills.some((f) => f.outcomeSide !== expected)) {
          pauseTrading(this.db, 'order ' + result.orderId + ' for ' + d.direction + ' ' + d.ticker + ' filled as ' +
            fills.map((f) => f.outcomeSide).join('/') + '. Check the position on Kalshi before resuming.');
          return null;
        }
        return this.aggregate(d, fills);
      }
      if (i < this.retries) await sleep(this.delayMs);
    }
    const contracts = Math.round(result.fillCount);
    const avgYes = result.averageFillPrice ?? (d.direction === 'YES' ? d.limitPrice : TICKS_PER_DOLLAR - d.limitPrice);
    const price = d.direction === 'YES' ? avgYes : TICKS_PER_DOLLAR - avgYes;
    return {
      contracts,
      contractPrice: price,
      cost: contracts * price,
      fees: Math.round((result.averageFeePaid ?? 0) * contracts),
    };
  }

  private aggregate(d: TradeDecision, fills: { count: number; yesPrice: number; noPrice: number; fee: number }[]): ActualFill {
    const contracts = Math.round(fills.reduce((s, f) => s + f.count, 0));
    const cost = Math.round(fills.reduce((s, f) => s + f.count * (d.direction === 'YES' ? f.yesPrice : f.noPrice), 0));
    const fees = fills.reduce((s, f) => s + f.fee, 0);
    return { contracts, contractPrice: Math.round(cost / contracts), cost, fees };
  }
}
