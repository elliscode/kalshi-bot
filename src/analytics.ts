// Analytics for the blog post: trade performance, and calibration of AI vs market probabilities
// against actual outcomes (across every predicted market, not just traded ones).
import type { DB } from './db/db.ts';
import { TICKS_PER_DOLLAR } from './money.ts';
import { localDate } from './time.ts';

interface TradeRow {
  id: number;
  status: string;
  market_probability: number;
  model_probability: number;
  probability_edge_pts: number;
  direction: string;
  cost: number;
  estimated_fees: number;
  actual_pnl: number | null;
  opened_at: string;
  close_time: string | null;
  model_provider: string;
  model_name: string;
  news_article_ids: string;
  category: string | null;
}

interface PredOutcome {
  model_probability: number;
  market_probability: number;
  outcome: number; // 1 = YES, 0 = NO
  provider: string;
  model: string;
  prompt_version: string;
  category: string | null;
  hours_to_close: number | null;
}

export interface Group {
  key: string;
  trades: number;
  wins: number;
  pnl: number; // ticks
  staked: number; // ticks
}

export interface CalibrationBucket {
  bucket: string;
  n: number;
  avgPredicted: number;
  actualRate: number;
}

function group(rows: TradeRow[], key: (t: TradeRow) => string): Group[] {
  const map = new Map<string, Group>();
  for (const t of rows) {
    const k = key(t);
    const g = map.get(k) ?? { key: k, trades: 0, wins: 0, pnl: 0, staked: 0 };
    g.trades++;
    if (t.status === 'won') g.wins++;
    g.pnl += t.actual_pnl ?? 0;
    g.staked += t.cost + t.estimated_fees;
    map.set(k, g);
  }
  return [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function decileLabel(p: number): string {
  const lo = Math.min(9, Math.floor(p * 10)) * 10;
  return lo + '–' + (lo + 10) + '%';
}

function hoursBucket(h: number | null): string {
  if (h === null) return 'unknown';
  if (h < 6) return '<6h';
  if (h < 12) return '6–12h';
  return '12–24h';
}

export function calibration(rows: PredOutcome[], pick: (r: PredOutcome) => number): CalibrationBucket[] {
  const map = new Map<string, { n: number; sumP: number; yes: number }>();
  for (const r of rows) {
    const p = pick(r);
    const k = decileLabel(p);
    const b = map.get(k) ?? { n: 0, sumP: 0, yes: 0 };
    b.n++;
    b.sumP += p;
    b.yes += r.outcome;
    map.set(k, b);
  }
  return [...map.entries()]
    .sort((a, b) => parseInt(a[0]) - parseInt(b[0]))
    .map(([bucket, b]) => ({ bucket, n: b.n, avgPredicted: b.sumP / b.n, actualRate: b.yes / b.n }));
}

export function brier(rows: PredOutcome[], pick: (r: PredOutcome) => number): number | null {
  if (!rows.length) return null;
  return rows.reduce((s, r) => s + (pick(r) - r.outcome) ** 2, 0) / rows.length;
}

export function analytics(db: DB, timezone: string) {
  const trades = db.prepare(`
    SELECT t.*, e.category FROM paper_trades t LEFT JOIN kalshi_events e ON e.ticker = t.event_ticker ORDER BY t.id`).all() as TradeRow[];
  const closed = trades.filter((t) => t.status === 'won' || t.status === 'lost');
  const totalPnl = closed.reduce((s, t) => s + (t.actual_pnl ?? 0), 0);
  const staked = closed.reduce((s, t) => s + t.cost + t.estimated_fees, 0);
  const wins = closed.filter((t) => t.status === 'won').length;

  // Days with at least one completed (non-dry) run and no trade.
  const runs = db.prepare("SELECT started_at, decision FROM strategy_runs WHERE dry_run = 0 AND status IN ('ok', 'failed')").all() as
    { started_at: string; decision: string }[];
  const days = new Map<string, boolean>();
  for (const r of runs) {
    const d = localDate(new Date(r.started_at), timezone);
    days.set(d, (days.get(d) ?? false) || r.decision === 'TRADE');
  }

  // Article -> feed, to attribute trades to news sources.
  const feedOf = new Map(
    (db.prepare('SELECT a.id, f.name FROM articles a JOIN feeds f ON f.id = a.feed_id').all() as { id: number; name: string }[])
      .map((r) => [r.id, r.name]),
  );
  const bySource = new Map<string, Group>();
  for (const t of closed) {
    const feeds = new Set((JSON.parse(t.news_article_ids) as number[]).map((id) => feedOf.get(id) ?? 'unknown'));
    if (!feeds.size) feeds.add('(no article cited)');
    for (const f of feeds) {
      const g = bySource.get(f) ?? { key: f, trades: 0, wins: 0, pnl: 0, staked: 0 };
      g.trades++;
      if (t.status === 'won') g.wins++;
      g.pnl += t.actual_pnl ?? 0;
      g.staked += t.cost + t.estimated_fees;
      bySource.set(f, g);
    }
  }

  const preds = (db.prepare(`
    SELECT p.model_probability, p.market_probability, r.result, p.provider, p.model, p.prompt_version, e.category,
           (julianday(m.close_time) - julianday(p.created_at)) * 24 AS hours_to_close
    FROM predictions p
    JOIN market_results r ON r.ticker = p.ticker
    LEFT JOIN markets m ON m.ticker = p.ticker
    LEFT JOIN kalshi_events e ON e.ticker = p.event_ticker
    WHERE r.result IN ('yes', 'no')`).all() as (Omit<PredOutcome, 'outcome'> & { result: string })[])
    .map((r) => ({ ...r, outcome: r.result === 'yes' ? 1 : 0 }));

  const byModel = new Map<string, PredOutcome[]>();
  const byCategory = new Map<string, PredOutcome[]>();
  for (const p of preds) {
    const mk = p.provider + '/' + p.model + ' ' + p.prompt_version;
    byModel.set(mk, [...(byModel.get(mk) ?? []), p]);
    const ck = p.category ?? 'unknown';
    byCategory.set(ck, [...(byCategory.get(ck) ?? []), p]);
  }
  const brierTable = (m: Map<string, PredOutcome[]>) => [...m.entries()].sort().map(([key, rows]) => ({
    key, n: rows.length, aiBrier: brier(rows, (r) => r.model_probability), marketBrier: brier(rows, (r) => r.market_probability),
  }));

  return {
    trades: {
      total: trades.length,
      open: trades.filter((t) => t.status === 'open').length,
      wins,
      losses: closed.length - wins,
      voids: trades.filter((t) => t.status === 'void').length,
      winRate: closed.length ? wins / closed.length : null,
      totalPnl,
      staked,
      roi: staked ? totalPnl / staked : null,
      avgEdgePts: trades.length ? trades.reduce((s, t) => s + Math.abs(t.probability_edge_pts), 0) / trades.length : null,
      avgPnl: closed.length ? totalPnl / closed.length : null,
    },
    noTradeDays: [...days.values()].filter((traded) => !traded).length,
    runDays: days.size,
    pnlByMarketProbability: group(closed, (t) => decileLabel(t.market_probability)),
    pnlByHorizon: group(closed, (t) => hoursBucket(t.close_time ? (Date.parse(t.close_time) - Date.parse(t.opened_at)) / 3600000 : null)),
    pnlByCategory: group(closed, (t) => t.category ?? 'unknown'),
    pnlByModel: group(closed, (t) => t.model_provider + '/' + t.model_name),
    pnlBySource: [...bySource.values()].sort((a, b) => a.key.localeCompare(b.key)),
    calibration: {
      n: preds.length,
      ai: calibration(preds, (r) => r.model_probability),
      market: calibration(preds, (r) => r.market_probability),
      aiBrier: brier(preds, (r) => r.model_probability),
      marketBrier: brier(preds, (r) => r.market_probability),
      byModel: brierTable(byModel),
      byCategory: brierTable(byCategory),
      byHorizon: brierTable(new Map(Object.entries(Object.groupBy(preds, (p) => hoursBucket(p.hours_to_close))) as [string, PredOutcome[]][])),
    },
    ticksPerDollar: TICKS_PER_DOLLAR,
  };
}
