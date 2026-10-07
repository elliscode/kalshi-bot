// In-process schedule: daily run, resolution checks and position snapshots. Times use the
// configured timezone. A job that is still running when its next slot comes is skipped.
import cron from 'node-cron';
import type { Config } from '../config/config.ts';
import type { DB } from '../db/db.ts';
import { PublicKalshiClient } from '../kalshi/PublicKalshiClient.ts';
import { newsModelFromConfig, predictionModelFromConfig } from '../models/factory.ts';
import { RssFeedIngestor } from '../news/RssFeedIngestor.ts';
import { PaperExecutionService } from '../paper/ExecutionService.ts';
import { runDaily } from './dailyRun.ts';
import { runResolve } from './resolveJob.ts';
import { runSnapshot } from './snapshotJob.ts';

export function startScheduler(db: DB, cfg: Config): () => void {
  const kalshi = new PublicKalshiClient(cfg.kalshi.baseUrl, cfg.kalshi.minIntervalMs);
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
      console.log('[daily] starting scheduled run');
      await runDaily({
        db, cfg, kalshi, ingestor: new RssFeedIngestor(),
        newsModel: newsModelFromConfig(cfg), predictionModel: predictionModelFromConfig(cfg),
        executor: new PaperExecutionService(db),
      });
    }), { ...opts, name: 'daily' }),
    cron.schedule(cfg.schedule.resolve, guard('resolve', () => runResolve(db, cfg, kalshi)), { ...opts, name: 'resolve' }),
    cron.schedule(cfg.schedule.snapshot, guard('snapshot', () => runSnapshot(db, kalshi)), { ...opts, name: 'snapshot' }),
  ];
  console.log('[scheduler] daily run "' + cfg.schedule.dailyRun + '", resolve "' + cfg.schedule.resolve +
    '", snapshot "' + cfg.schedule.snapshot + '" (' + cfg.timezone + ')');
  return () => tasks.forEach((t) => t.stop());
}
