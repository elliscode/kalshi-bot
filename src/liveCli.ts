// `node src/cli.ts live <command>`: Kalshi account checks, the kill switch, and a manual
// demo-only test order.
import crypto from 'node:crypto';
import type { Config } from './config/config.ts';
import type { DB } from './db/db.ts';
import { lastReconcile, runReconcile } from './jobs/reconcileJob.ts';
import { pauseState, pauseTrading, resumeTrading } from './live/killSwitch.ts';
import { assertModeAllowed, modeLabel } from './live/mode.ts';
import { dollarsToTicks, formatDollars, TICKS_PER_DOLLAR } from './money.ts';
import { tradingClient } from './runtime.ts';

export const LIVE_USAGE = `  live check                      Check the Kalshi key: environment, balance, positions (never trades)
  live status                     Kill switch and last reconciliation
  live pause [reason]             Stop opening positions (predictions and settlement continue)
  live resume                     Allow trading again
  live reconcile                  Compare the ledger with the Kalshi account now
  live order-test --ticker T --side yes|no --count 1 --price 0.45
                                  DEMO ONLY: place one immediate-or-cancel order by hand
                                  (--price is the price of the side you buy)`;

export interface LiveArgs {
  ticker?: string;
  side?: string;
  count?: string;
  price?: string;
}

export async function liveCommand(db: DB, cfg: Config, sub: string | undefined, rest: string[], args: LiveArgs): Promise<void> {
  switch (sub) {
    case 'check': {
      console.log('Config mode: ' + modeLabel(cfg) + '; Kalshi environment: ' + cfg.kalshi.environment);
      try {
        assertModeAllowed(cfg, db);
        console.log('Mode checks: OK for this database');
      } catch (err) {
        console.log('Mode checks: WOULD REFUSE TO START: ' + (err instanceof Error ? err.message : String(err)));
      }
      const client = tradingClient(cfg);
      const balance = await client.getBalance();
      console.log('Kalshi ' + client.environment + ' balance: ' + formatDollars(balance));
      const positions = await client.getPositions();
      console.log('Open Kalshi positions: ' + (positions.length ? '' : 'none'));
      for (const p of positions) console.log('  ' + p.ticker + ': ' + (p.position > 0 ? p.position + ' YES' : -p.position + ' NO'));
      console.log('Key works. No orders were placed.');
      return;
    }
    case 'status': {
      const p = pauseState(db);
      console.log('Trading: ' + (p.paused ? 'PAUSED since ' + p.at + ': ' + p.reason : 'allowed'));
      const r = lastReconcile(db);
      console.log('Last reconciliation: ' + (r ? r.at + ' ' + (r.ok ? 'OK' : 'MISMATCH: ' + r.problems.join('; ')) +
        ' (Kalshi cash ' + formatDollars(r.kalshiBalance) + ', ledger ' + formatDollars(r.ledgerBalance) + ')' : 'never'));
      return;
    }
    case 'pause':
      pauseTrading(db, rest.join(' ') || 'paused by hand');
      console.log('Trading paused. Predictions and settlement continue. Resume with: node src/cli.ts live resume');
      return;
    case 'resume':
      resumeTrading(db);
      console.log('Trading allowed again.');
      return;
    case 'reconcile': {
      const r = await runReconcile(db, tradingClient(cfg));
      if (!r.ok) process.exitCode = 1;
      return;
    }
    case 'order-test': {
      if (cfg.kalshi.environment !== 'demo') throw new Error('order-test only runs against the Kalshi demo environment');
      const { ticker, side, count, price } = args;
      if (!ticker || (side !== 'yes' && side !== 'no') || !count || !price) {
        throw new Error('Usage: live order-test --ticker T --side yes|no --count 1 --price 0.45');
      }
      const sidePrice = dollarsToTicks(Number(price));
      const client = tradingClient(cfg);
      const order = {
        ticker,
        side: side === 'yes' ? 'bid' as const : 'ask' as const,
        count: Number(count),
        yesPrice: side === 'yes' ? sidePrice : TICKS_PER_DOLLAR - sidePrice,
        clientOrderId: crypto.randomUUID(),
      };
      console.log('Placing DEMO order: ' + JSON.stringify(order));
      const res = await client.createOrder(order);
      console.log('Order ' + res.orderId + ': filled ' + res.fillCount + ', cancelled ' + res.remainingCount);
      const fills = await client.getFills({ orderId: res.orderId });
      for (const f of fills) {
        console.log('  fill: ' + f.count + ' ' + f.outcomeSide.toUpperCase() + ' @ YES ' + formatDollars(f.yesPrice) + ' / NO ' +
          formatDollars(f.noPrice) + ', fee ' + formatDollars(f.fee));
      }
      const pos = (await client.getPositions()).find((p) => p.ticker === ticker);
      console.log('Position now: ' + (pos ? (pos.position > 0 ? pos.position + ' YES' : -pos.position + ' NO') : 'none'));
      if (fills.some((f) => f.outcomeSide !== side)) console.log('WARNING: a fill landed on the other side. Do not enable LIVE until this is understood.');
      return;
    }
    default:
      console.log(LIVE_USAGE);
      process.exitCode = 1;
  }
}
