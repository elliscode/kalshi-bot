// Deterministic offline provider for tests and `run --fake-models`: no network, no cost.
import crypto from 'node:crypto';
import type { ArticleInput, ArticleSummary, NewsModel } from '../NewsModel.ts';
import type { EventContext, MarketPrediction, NewsItem, PredictionModel } from '../PredictionModel.ts';
import { MARKET_PREDICTION_PROMPT, NEWS_SUMMARY_PROMPT } from '../prompts.ts';
import type { ModelCallMeta, ModelResult } from '../types.ts';

function meta(promptVersion: string, request: unknown, response: unknown): ModelCallMeta {
  const requestJson = JSON.stringify(request);
  return {
    provider: 'fake',
    model: 'fake',
    modelVersion: 'fake-1',
    promptVersion,
    requestHash: crypto.createHash('sha256').update(requestJson).digest('hex'),
    requestJson,
    responseJson: JSON.stringify(response),
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    latencyMs: 0,
  };
}

// A stable pseudo-random number in [0, 1) from a string.
function unit(s: string): number {
  return crypto.createHash('sha256').update(s).digest().readUInt32BE(0) / 2 ** 32;
}

export interface FakeOptions {
  // Override the prediction for a ticker (tests). Return null to fall back to the default.
  predict?: (ticker: string, marketProbability: number) => Partial<MarketPrediction> | null;
  failSummaries?: boolean;
  failPredictions?: boolean;
}

export class FakeModel implements NewsModel, PredictionModel {
  readonly provider = 'fake';
  readonly model = 'fake';
  readonly summaryPromptVersion = NEWS_SUMMARY_PROMPT;
  readonly predictionPromptVersion = MARKET_PREDICTION_PROMPT;
  private readonly opts: FakeOptions;

  constructor(opts: FakeOptions = {}) {
    this.opts = opts;
  }

  async summarize(article: ArticleInput): Promise<ModelResult<ArticleSummary>> {
    if (this.opts.failSummaries) throw new Error('fake summary failure');
    const value: ArticleSummary = {
      lines: [article.title, (article.body || '').slice(0, 120) || '(no text)', 'Fake summary for testing.'],
    };
    return { value, meta: meta(this.summaryPromptVersion, { id: article.id }, value) };
  }

  async estimateProbabilities(event: EventContext, news: NewsItem[]): Promise<ModelResult<MarketPrediction[]>> {
    if (this.opts.failPredictions) throw new Error('fake prediction failure');
    const value = event.markets.map((m): MarketPrediction => {
      const base: MarketPrediction = {
        ticker: m.ticker,
        // Market price nudged by up to +/-10 points.
        modelProbability: Math.min(0.99, Math.max(0.01, m.marketProbability + (unit(m.ticker) - 0.5) * 0.2)),
        confidence: 0.5,
        reasoning: 'Fake prediction.',
        relevantArticleIds: news.slice(0, 1).map((n) => n.id),
      };
      return { ...base, ...(this.opts.predict?.(m.ticker, m.marketProbability) ?? {}) };
    });
    return { value, meta: meta(this.predictionPromptVersion, { event: event.eventTicker }, value) };
  }
}
