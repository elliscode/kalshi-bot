// Versioned prompts. A prompt's version is stored with every model result, so performance changes
// can be told apart from prompt/model changes. Changing a prompt file or the message format built
// here means adding a new version (e.g. news_summary_v2.md), never editing an existing one.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../config/config.ts';
import type { ArticleInput } from './NewsModel.ts';
import type { EventContext, NewsItem } from './PredictionModel.ts';

export const NEWS_SUMMARY_PROMPT = 'NEWS_SUMMARY_PROMPT_V1';
export const MARKET_PREDICTION_PROMPT = 'MARKET_PREDICTION_PROMPT_V1';
export const MARKET_PREDICTION_DECISIONS_PROMPT = 'MARKET_PREDICTION_DECISIONS_V1';
export const TRADE_EXPLANATION_PROMPT = 'TRADE_EXPLANATION_PROMPT_V1';

const FILES: Record<string, string> = {
  NEWS_SUMMARY_PROMPT_V1: 'news_summary_v1.md',
  MARKET_PREDICTION_PROMPT_V1: 'market_prediction_v1.md',
  MARKET_PREDICTION_DECISIONS_V1: 'market_prediction_decisions_v1.md',
  TRADE_EXPLANATION_PROMPT_V1: 'trade_explanation_v1.md',
};

const cache = new Map<string, string>();

export function promptText(version: string): string {
  const file = FILES[version];
  if (!file) throw new Error('Unknown prompt version ' + version);
  let text = cache.get(version);
  if (text === undefined) {
    text = fs.readFileSync(path.join(ROOT, 'prompts', file), 'utf8').trim();
    cache.set(version, text);
  }
  return text;
}

export function summaryUserMessage(a: ArticleInput): string {
  return [
    'Source: ' + a.source,
    'Published: ' + (a.publishedAt ?? 'unknown'),
    'Title: ' + a.title,
    '',
    a.body || '(no article text available; summarize from the title)',
  ].join('\n');
}

// Shared by every event call in a run, so it goes first (cacheable prefix).
export function newsMessage(news: NewsItem[]): string {
  if (!news.length) return "Today's news: (no articles available)";
  const lines = ["Today's news (" + news.length + ' articles):'];
  for (const n of news) {
    lines.push('', '[' + n.id + '] ' + n.title + ' (' + n.source + ', ' + (n.publishedAt ?? 'undated') + ')', n.summary);
  }
  return lines.join('\n');
}

const pct = (p: number) => (p * 100).toFixed(1) + '%';

export function eventMessage(e: EventContext, now: Date): string {
  const lines = [
    'Current time: ' + now.toISOString(),
    'Event: ' + e.title + (e.subTitle ? ' (' + e.subTitle + ')' : ''),
    'Category: ' + e.category,
    'Event ticker: ' + e.eventTicker,
    '',
    'Markets:',
  ];
  for (const m of e.markets) {
    lines.push(
      '',
      '- ticker: ' + m.ticker,
      '  title: ' + m.title + (m.yesSubTitle ? ' | YES means: ' + m.yesSubTitle : ''),
      '  closes: ' + (m.closeTime ?? 'unknown'),
      '  market-implied probability: ' + pct(m.marketProbability) + ' (bid ' + pct(m.yesBid) + ', ask ' + pct(m.yesAsk) + ')',
      '  rules: ' + (m.rules || '(none given)').replace(/\s+/g, ' ').slice(0, 1500),
    );
  }
  return lines.join('\n');
}

// A prompt file made of "## name" sections (used by the Decisions prompt). HTML comments are dropped.
export function promptSections(version: string): Record<string, string> {
  const out: Record<string, string> = {};
  const text = promptText(version).replace(/<!--[\s\S]*?-->/g, '');
  for (const part of text.split(/^## /m).slice(1)) {
    const nl = part.indexOf('\n');
    out[part.slice(0, nl).trim()] = part.slice(nl + 1).trim();
  }
  return out;
}

export function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? values[k] : m));
}

export interface TradeToExplain {
  ticker: string;
  title: string;
  yesSubTitle: string;
  rules: string;
  closeTime: string | null;
  direction: 'YES' | 'NO';
  marketProbability: number;
  modelProbability: number;
}

export function tradeExplanationMessage(t: TradeToExplain): string {
  return [
    'Market: ' + t.title + (t.yesSubTitle ? ' | YES means: ' + t.yesSubTitle : '') + ' (' + t.ticker + ')',
    'Closes: ' + (t.closeTime ?? 'unknown'),
    'Rules: ' + (t.rules || '(none given)').replace(/\s+/g, ' ').slice(0, 1500),
    'Market-implied probability of YES: ' + pct(t.marketProbability),
    "Model's probability of YES: " + pct(t.modelProbability),
    'Trade: buy ' + t.direction,
  ].join('\n');
}
