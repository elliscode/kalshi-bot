// `node src/cli.ts compare`: prediction providers side by side for recent runs (e.g. the Responses
// provider and the Decisions provider run on the same day's news), plus calibration once markets
// have settled.
import { analytics } from './analytics.ts';
import type { Config } from './config/config.ts';
import type { DB } from './db/db.ts';

interface Row {
  run_id: string;
  provider: string;
  prompt_version: string;
  n: number;
  copies: number;
  avg_edge: number;
  avg_conf: number;
  qualifying: number;
  cost: number | null;
  latency: number | null;
}

export function compareProviders(db: DB, cfg: Config, limit = 20): void {
  const rows = db.prepare(`
    SELECT p.run_id, p.provider, p.prompt_version, COUNT(*) AS n,
      SUM(ABS(p.model_probability - p.market_probability) < 0.005) AS copies,
      AVG(ABS(p.model_probability - p.market_probability)) * 100 AS avg_edge,
      AVG(p.confidence) AS avg_conf,
      (SELECT COUNT(*) FROM candidates c WHERE c.run_id = p.run_id AND c.qualifies = 1) AS qualifying,
      (SELECT SUM(cost_usd) FROM model_runs m WHERE m.run_id = p.run_id AND m.role IN ('prediction', 'prewarm', 'explanation')) AS cost,
      (SELECT AVG(latency_ms) FROM model_runs m WHERE m.run_id = p.run_id AND m.role = 'prediction') AS latency
    FROM predictions p
    GROUP BY p.run_id, p.provider
    ORDER BY p.run_id DESC
    LIMIT ?`).all(limit) as Row[];
  if (!rows.length) {
    console.log('No predictions in this database yet.');
    return;
  }
  const pad = (s: string | number, n: number) => String(s).padStart(n);
  console.log('Run              Provider           Markets  Copied market  Avg |edge|  Avg conf  Pass  Predict cost  Avg call');
  for (const r of rows) {
    console.log(r.run_id.padEnd(17) + r.provider.padEnd(19) + pad(r.n, 7) + pad(Math.round((r.copies / r.n) * 100) + '%', 15) +
      pad(r.avg_edge.toFixed(1) + ' pts', 12) + pad(r.avg_conf.toFixed(2), 10) + pad(r.qualifying, 6) +
      pad(r.cost === null ? '?' : '$' + r.cost.toFixed(4), 14) + pad(r.latency === null ? '?' : (r.latency / 1000).toFixed(1) + 's', 10));
  }
  const cal = analytics(db, cfg.timezone).calibration;
  console.log('');
  if (!cal.n) {
    console.log('Calibration: no settled markets yet. Run `node src/cli.ts resolve` (with the same --db) after markets close.');
    return;
  }
  console.log('Calibration on settled markets (Brier score, lower is better):');
  for (const m of cal.byModel) {
    console.log('  ' + m.key.padEnd(52) + ' n=' + pad(m.n, 4) + '   AI ' + (m.aiBrier?.toFixed(4) ?? '-') + '   market ' + (m.marketBrier?.toFixed(4) ?? '-'));
  }
}
