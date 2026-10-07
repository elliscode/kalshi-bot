// In-process schedule: daily run, resolution checks (plus reconciliation in LIVE) and position
// snapshots. Times use the configured timezone. A job still running when its next slot comes is
// skipped.
import cron from 'node-cron';
import type { Config } from '../config/config.ts';
import type { DB } from '../db/db.ts';
import { explainerFromConfig, newsModelFromConfig, predictionModelFromConfig } from '../models/factory.ts';
import { RssFeedIngestor } from '../news/RssFeedIngestor.ts';
import type { Runtime } from '../runtime.ts';
import { runDaily } from './dailyRun.ts';
import { runReconcile } from './reconcileJob.ts';
import { runResolve } from './resolveJob.ts';
import { runSnapshot } from './snapshotJob.ts';

export function startScheduler(db: DB, cfg: Config, rt: Runtime): () => void {
  for (const [name, expr] of Object.entries({ dailyRun: cfg.schedule.dailyRun, resolve: cfg.schedule.resolve, snapshot: cfg.schedule.snapshot })) {
    if (!cron.validate(expr)) throw new Error('Invalid cron expression for schedule.' + name + ': ' + expr);
  }
  const opts = { timezone: cfg.timezone, noOverlap: true };
  const guard = (name: string, fn: () => Promise<unknown>) => async () => {
    try {
      await fn();
    } catch (err) {
      console.error('[' + name + '] failed:', err instanceof Error ? err.stack : err);
    }
  };

  const tasks = [
    cron.schedule(cfg.schedule.dailyRun, guard('daily', async () => {
      console.log('[daily] starting scheduled run (' + rt.label + ')');
      await runDaily({
        db, cfg, kalshi: rt.kalshi, ingestor: new RssFeedIngestor(),
        newsModel: newsModelFromConfig(cfg), predictionModel: predictionModelFromConfig(cfg),
        explainer: explainerFromConfig(cfg), executor: rt.executor,
      });
    }), { ...opts, name: 'daily' }),
    cron.schedule(cfg.schedule.resolve, guard('resolve', async () => {
      await runResolve(db, cfg, rt.kalshi, { trading: rt.trading });
      if (rt.trading) await runReconcile(db, rt.trading);
    }), { ...opts, name: 'resolve' }),
    cron.schedule(cfg.schedule.snapshot, guard('snapshot', () => runSnapshot(db, rt.kalshi)), { ...opts, name: 'snapshot' }),
  ];
  console.log('[scheduler] ' + rt.label + ': daily run "' + cfg.schedule.dailyRun + '", resolve "' + cfg.schedule.resolve +
    '", snapshot "' + cfg.schedule.snapshot + '" (' + cfg.timezone + ')');
  return () => tasks.forEach((t) => t.stop());
}
