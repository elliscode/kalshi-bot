// Command-line entry point. Run `node src/cli.ts help` for usage.
import { parseArgs } from 'node:util';
import { loadConfig } from './config/config.ts';
import { migrate, openDb, openMigratedDb, type DB } from './db/db.ts';
import { dollarsToTicks, formatDollars } from './money.ts';
import { explainerFromConfig, newsModelFromConfig, predictionModelFromConfig } from './models/factory.ts';
import { compareProviders } from './compare.ts';
import { FakeModel } from './models/providers/fake.ts';
import { addFeed, listFeeds, setFeedEnabled } from './news/feeds.ts';
import { RssFeedIngestor } from './news/RssFeedIngestor.ts';
import { currentBalance, experimentDay, getExperiment } from './paper/bankroll.ts';
import { openTrades } from './paper/trades.ts';
import { tierFor } from './strategy/sizing.ts';
import { runDaily } from './jobs/dailyRun.ts';
import { runResolve } from './jobs/resolveJob.ts';
import { runSnapshot } from './jobs/snapshotJob.ts';
import { runReconcile } from './jobs/reconcileJob.ts';
import { pauseState } from './live/killSwitch.ts';
import { modeLabel } from './live/mode.ts';
import { LIVE_USAGE, liveCommand } from './liveCli.ts';
import { createRuntime } from './runtime.ts';

const USAGE = `Usage: node src/cli.ts <command> [options]

  migrate                         Create/upgrade the SQLite database
  status                          Bankroll, tier, open position, last run
  feeds list                      List news feeds
  feeds add <url> --name <name> [--category <c>]
  feeds disable <id|url>          Stop ingesting a feed (history is kept)
  feeds enable <id|url>
  run [--dry-run] [--fake-models] [--no-page-fetch] [--max-events N] [--prediction-provider P]
                                  Run the daily pipeline now (P: openai | openai-decisions,
                                  overrides config for this run)
  compare                         Prediction providers side by side for recent runs
  resolve                         Settle the open position / record market results
  snapshot                        Snapshot the open position's market
  serve                           Start the dashboard server and the scheduler
  auth revoke-all                 Log out every dashboard session
${LIVE_USAGE}

Mode: "mode" in config.json is PAPER (default) or LIVE. LIVE also needs KALSHI_LIVE_TRADING=enabled
and a Kalshi key in .env, and its own database; production needs KALSHI_PRODUCTION=yes-real-money.

Global: --db <path> uses a different database file (e.g. a scratch DB for dry runs).`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      name: { type: 'string' },
      category: { type: 'string' },
      'dry-run': { type: 'boolean' },
      'fake-models': { type: 'boolean' },
      'no-page-fetch': { type: 'boolean' },
      'max-events': { type: 'string' },
      'prediction-provider': { type: 'string' },
      ticker: { type: 'string' },
      side: { type: 'string' },
      count: { type: 'string' },
      price: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, sub, arg] = positionals;
  if (!cmd || cmd === 'help' || values.help) {
    console.log(USAGE);
    return;
  }
  const cfg = loadConfig();

  if (cmd === 'migrate') {
    const db = openDb(values.db);
    const ran = migrate(db, console.log);
    console.log(ran.length ? 'Database up to date.' : 'Nothing to migrate.');
    return;
  }

  const db: DB = openMigratedDb(values.db);
  // Mode checks run here (refusing an unsafe LIVE start) for every command that trades or settles.
  const runtime = () => createRuntime(db, cfg);

  switch (cmd) {
    case 'status': {
      const exp = getExperiment(db);
      const bal = exp ? currentBalance(db) : dollarsToTicks(cfg.experiment.startingBankrollDollars);
      const tier = tierFor(bal);
      console.log('Mode: ' + (exp ? (exp.mode === 'LIVE' ? 'LIVE · ' + exp.kalshi_environment : 'PAPER') + ' (this database)' : modeLabel(cfg) + ' (config)'));
      const pause = pauseState(db);
      if (pause.paused) console.log('TRADING PAUSED: ' + pause.reason);
      console.log(exp ? 'Experiment day ' + experimentDay(exp, new Date(), cfg.timezone) +
        (exp.stopped_at ? ' (stopped: ' + exp.stop_reason + ')' : '') : 'Experiment not started (starts on the first run).');
      console.log('Bankroll: ' + formatDollars(bal) + '   bet tier ' + formatDollars(tier.tierBet) + '   next tier at ' + formatDollars(tier.nextThreshold));
      const open = openTrades(db);
      console.log('Open positions: ' + (open.length ? '' : 'NONE'));
      for (const t of open) console.log('  #' + t.id + ' ' + t.direction + ' ' + t.contracts + ' x ' + t.ticker + ' @ ' + formatDollars(t.contract_price));
      const run = db.prepare('SELECT run_id, status, decision, decision_reason FROM strategy_runs ORDER BY started_at DESC LIMIT 1').get() as
        { run_id: string; status: string; decision: string; decision_reason: string } | undefined;
      console.log('Last run: ' + (run ? run.run_id + ' ' + run.status + ': ' + run.decision + ' (' + run.decision_reason + ')' : 'none'));
      return;
    }
    case 'feeds': {
      if (sub === 'list' || !sub) {
        for (const f of listFeeds(db)) {
          console.log((f.enabled ? '  on ' : ' off ') + String(f.id).padStart(3) + '  ' + f.name + '  ' + f.url +
            (f.category ? '  [' + f.category + ']' : '') + (f.last_error ? '  LAST ERROR: ' + f.last_error : ''));
        }
        return;
      }
      if (sub === 'add') {
        if (!arg || !values.name) throw new Error('Usage: feeds add <url> --name <name> [--category <c>]');
        console.log('Added feed #' + addFeed(db, arg, values.name, values.category ?? null));
        return;
      }
      if (sub === 'disable' || sub === 'enable') {
        if (!arg) throw new Error('Usage: feeds ' + sub + ' <id|url>');
        const n = setFeedEnabled(db, arg, sub === 'enable');
        console.log(n ? 'Feed ' + sub + 'd.' : 'No such feed.');
        return;
      }
      throw new Error('Unknown feeds command ' + sub);
    }
    case 'run': {
      const rt = runtime();
      const fake = values['fake-models'] ? new FakeModel() : null;
      const result = await runDaily({
        db,
        cfg,
        kalshi: rt.kalshi,
        ingestor: new RssFeedIngestor(),
        newsModel: fake ?? newsModelFromConfig(cfg),
        predictionModel: fake ?? predictionModelFromConfig(cfg, values['prediction-provider']),
        explainer: fake ?? explainerFromConfig(cfg),
        executor: rt.executor,
        dryRun: values['dry-run'] ?? false,
        fetchPages: !values['no-page-fetch'],
        maxEvents: values['max-events'] ? Number(values['max-events']) : undefined,
      });
      console.log('\n' + result.runId + ': ' + result.status + ' — ' + result.decision + (result.decisionReason ? ' (' + result.decisionReason + ')' : ''));
      if (result.status === 'failed') process.exitCode = 1;
      return;
    }
    case 'resolve': {
      const rt = runtime();
      const s = await runResolve(db, cfg, rt.kalshi, { trading: rt.trading });
      console.log('Checked ' + s.pendingChecked + ' markets, recorded ' + s.resultsRecorded + ' results' +
        (s.tradesSettled.length ? ', settled ' + s.tradesSettled.join('; ') : '') + '. Bankroll ' + formatDollars(currentBalance(db)));
      if (rt.trading) await runReconcile(db, rt.trading);
      return;
    }
    case 'snapshot': {
      console.log('Snapshotted ' + (await runSnapshot(db, runtime().kalshi)) + ' market(s).');
      return;
    }
    case 'serve': {
      const { startServer } = await import('./api/server.ts');
      await startServer(db, cfg, runtime());
      return;
    }
    case 'compare':
      compareProviders(db, cfg);
      return;
    case 'live': {
      await liveCommand(db, cfg, sub, positionals.slice(2), values);
      return;
    }
    case 'auth': {
      if (sub !== 'revoke-all') throw new Error('Usage: auth revoke-all');
      const n = db.prepare('DELETE FROM sessions').run().changes;
      console.log('Revoked ' + n + ' session(s).');
      return;
    }
    default:
      console.log(USAGE);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
