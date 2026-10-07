import type { ModelCallMeta, ModelResult } from './types.ts';

export interface MarketContext {
  ticker: string;
  title: string;
  yesSubTitle: string;
  rules: string;
  closeTime: string | null;
  marketProbability: number; // mid-price, 0..1
  yesBid: number; // 0..1
  yesAsk: number; // 0..1
}

// All eligible markets in one Kalshi event go to the model together, so strike ladders
// ("above 4,500", "above 4,550", ...) get mutually consistent probabilities.
export interface EventContext {
  eventTicker: string;
  title: string;
  subTitle: string;
  category: string;
  markets: MarketContext[];
}

export interface NewsItem {
  id: string; // e.g. "a123" (article id 123)
  title: string;
  source: string;
  publishedAt: string | null;
  summary: string;
}

export interface MarketPrediction {
  ticker: string;
  modelProbability: number; // P(YES), 0..1
  confidence: number; // 0..1
  reasoning: string;
  relevantArticleIds: string[];
}

export interface PredictionModel {
  readonly provider: string;
  readonly model: string;
  readonly predictionPromptVersion: string;
  // False when predictions come without written reasoning (the chosen trade then gets an
  // explanation from a TradeExplainer).
  readonly writesReasoning: boolean;
  // `cacheKey` groups calls that share the same news prefix (one run) for provider prompt caching.
  estimateProbabilities(event: EventContext, news: NewsItem[], cacheKey: string): Promise<ModelResult<MarketPrediction[]>>;
  // Optional: prepare the provider's prompt cache for a run's shared news prefix.
  prewarm?(news: NewsItem[], cacheKey: string): Promise<ModelCallMeta>;
}

export function articleRef(id: number): string {
  return 'a' + id;
}

export function parseArticleRef(ref: string): number | null {
  const m = /^a(\d+)$/.exec(ref.trim());
  return m ? Number(m[1]) : null;
}
