// Outgoing RSS feed of paper trades. Each trade is published once when opened; its result is a
// separate later item, so the original publication is never rewritten.
import type { DB } from '../db/db.ts';
import { formatDollars, formatPct } from '../money.ts';
import { allTrades, type PaperTradeRow } from '../paper/trades.ts';

const LABEL = 'PAPER TRADE — NOT A REAL KALSHI ORDER';

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function rfc822(iso: string): string {
  return new Date(iso).toUTCString();
}

function item(title: string, body: string[], guid: string, date: string, link: string): string {
  return [
    '<item>',
    '<title>' + esc(title) + '</title>',
    '<link>' + esc(link) + '</link>',
    '<guid isPermaLink="false">' + esc(guid) + '</guid>',
    '<pubDate>' + rfc822(date) + '</pubDate>',
    '<description>' + esc(body.join('\n')) + '</description>',
    '</item>',
  ].join('\n');
}

function openedItem(t: PaperTradeRow, base: string): string {
  const edge = t.probability_edge_pts;
  return item(
    LABEL + ': ' + t.direction + ' ' + t.market_question,
    [
      LABEL,
      'Market: ' + t.market_question + ' (' + t.ticker + ')',
      'Direction: ' + t.direction,
      'Entry price: ' + formatDollars(t.contract_price) + ' x ' + t.contracts + ' contracts',
      'Hypothetical bet: ' + formatDollars(t.cost + t.estimated_fees) + ' (incl. ' + formatDollars(t.estimated_fees) + ' modelled fees)',
      'Market probability: ' + formatPct(t.market_probability, 1),
      'AI probability: ' + formatPct(t.model_probability, 1),
      'Discrepancy: ' + (edge >= 0 ? '+' : '') + edge.toFixed(1) + ' pts',
      'Reasoning: ' + t.reasoning,
    ],
    'paper-trade-' + t.id + '-opened',
    t.opened_at,
    base + '/#trade-' + t.id,
  );
}

function resultItem(t: PaperTradeRow, base: string): string {
  const outcome = t.status === 'void' ? 'VOID (refunded)' : t.status.toUpperCase();
  return item(
    LABEL + ' RESULT: ' + outcome + ' ' + t.market_question,
    [
      LABEL,
      'Result for paper trade #' + t.id + ' (' + t.direction + ' ' + t.ticker + '), published ' + t.opened_at,
      'Market settled: ' + (t.result ?? '-'),
      'Outcome: ' + outcome,
      'Hypothetical P/L: ' + formatDollars(t.actual_pnl ?? 0),
    ],
    'paper-trade-' + t.id + '-result',
    t.resolved_at!,
    base + '/#trade-' + t.id,
  );
}

export function tradeFeedXml(db: DB, publicHost: string): string {
  const base = 'https://' + publicHost;
  const entries: { date: string; xml: string }[] = [];
  for (const t of allTrades(db)) {
    entries.push({ date: t.opened_at, xml: openedItem(t, base) });
    if (t.resolved_at) entries.push({ date: t.resolved_at, xml: resultItem(t, base) });
  }
  entries.sort((a, b) => b.date.localeCompare(a.date));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    '<channel>',
    '<title>AI Kalshi paper trades</title>',
    '<link>' + esc(base) + '/</link>',
    '<description>Hypothetical trades from an AI paper-trading experiment. ' + LABEL + '. No real money is involved.</description>',
    ...entries.map((e) => e.xml),
    '</channel>',
    '</rss>',
  ].join('\n');
}
