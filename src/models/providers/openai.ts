// OpenAI provider (Responses API with strict JSON-schema output). Implements both roles; which
// model each role uses comes from config.
import crypto from 'node:crypto';
import OpenAI from 'openai';
import { z } from 'zod';
import type { ArticleInput, ArticleSummary, NewsModel } from '../NewsModel.ts';
import type { EventContext, MarketPrediction, NewsItem, PredictionModel } from '../PredictionModel.ts';
import {
  MARKET_PREDICTION_PROMPT, NEWS_SUMMARY_PROMPT, TRADE_EXPLANATION_PROMPT, eventMessage, newsMessage, promptText,
  summaryUserMessage, tradeExplanationMessage, type TradeToExplain,
} from '../prompts.ts';
import type { TradeExplainer, TradeExplanation } from '../TradeExplainer.ts';
import { ModelCallError, type ModelCallMeta, type ModelResult } from '../types.ts';
import { CallSpacer } from '../spacer.ts';

const SummarySchema = z.object({ line1: z.string().min(1), line2: z.string().min(1), line3: z.string().min(1) });

const SUMMARY_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['line1', 'line2', 'line3'],
  properties: { line1: { type: 'string' }, line2: { type: 'string' }, line3: { type: 'string' } },
};

const PredictionSchema = z.object({
  predictions: z.array(z.object({
    ticker: z.string(),
    model_probability: z.number().min(0).max(1),
    confidence: z.number().min(0).max(1),
    reasoning: z.string(),
    relevant_article_ids: z.array(z.string()),
  })),
});

const PREDICTION_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['predictions'],
  properties: {
    predictions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ticker', 'model_probability', 'confidence', 'reasoning', 'relevant_article_ids'],
        properties: {
          ticker: { type: 'string' },
          model_probability: { type: 'number' },
          confidence: { type: 'number' },
          reasoning: { type: 'string' },
          relevant_article_ids: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
};

type TextPart = { type: 'input_text'; text: string; prompt_cache_breakpoint?: { mode: 'explicit' } };
type Message = { role: 'user'; content: string | TextPart[] };

// Prompt caching on GPT-5.6+ models (OpenAI prompt-caching guide): with no prompt_cache_options the
// only cache point is implicit, at the end of the last message. Every prediction call ends with a
// different event, so nothing was ever reused. Instead, an explicit breakpoint marks the end of the
// news block, so instructions + output schema + news form one prefix shared by every event call in
// a run. Entries live 30 minutes after their last use.
const PREDICTION_CACHE = { mode: 'explicit' as const, ttl: '30m' as const };

function cachedNewsMessage(news: NewsItem[]): Message {
  return { role: 'user', content: [{ type: 'input_text', text: newsMessage(news), prompt_cache_breakpoint: { mode: 'explicit' } }] };
}

const ExplanationSchema = z.object({ explanation: z.string().min(1), relevant_article_ids: z.array(z.string()) });

const EXPLANATION_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['explanation', 'relevant_article_ids'],
  properties: { explanation: { type: 'string' }, relevant_article_ids: { type: 'array', items: { type: 'string' } } },
};

export class OpenAiModel implements NewsModel, PredictionModel, TradeExplainer {
  readonly provider = 'openai';
  readonly model: string;
  readonly summaryPromptVersion = NEWS_SUMMARY_PROMPT;
  readonly predictionPromptVersion = MARKET_PREDICTION_PROMPT;
  readonly explanationPromptVersion = TRADE_EXPLANATION_PROMPT;
  readonly writesReasoning = true;
  private readonly client: OpenAI;
  private readonly spacer: CallSpacer;

  constructor(model: string, apiKey: string | undefined, bufferMs = 0) {
    if (!apiKey) throw new Error('OPENAI_API_KEY is not set (see .env.example)');
    this.model = model;
    this.spacer = new CallSpacer(bufferMs);
    this.client = new OpenAI({ apiKey, maxRetries: 3, timeout: 120000 });
  }

  private async call(
    promptVersion: string,
    input: Message[],
    schemaName: string,
    schema: Record<string, unknown>,
    cache?: { key: string; prewarm?: boolean },
  ): Promise<{ json: unknown; meta: ModelCallMeta }> {
    const request = {
      model: this.model,
      instructions: promptText(promptVersion),
      input,
      text: { format: { type: 'json_schema' as const, name: schemaName, schema, strict: true } },
      ...(cache ? {
        prompt_cache_key: cache.key,
        prompt_cache_options: cache.prewarm ? { ...PREDICTION_CACHE, prewarm: true } : PREDICTION_CACHE,
      } : {}),
    };
    const requestJson = JSON.stringify(request);
    const meta: ModelCallMeta = {
      provider: this.provider,
      model: this.model,
      modelVersion: null,
      promptVersion,
      requestHash: crypto.createHash('sha256').update(requestJson).digest('hex'),
      requestJson,
      responseJson: null,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      latencyMs: 0,
    };
    let started = Date.now();
    try {
      const res = await this.spacer.run(() => {
        started = Date.now(); // latency excludes time queued behind the buffer
        return this.client.responses.create(request);
      });
      meta.latencyMs = Date.now() - started;
      meta.modelVersion = res.model ?? null;
      meta.inputTokens = res.usage?.input_tokens ?? null;
      meta.cachedInputTokens = res.usage?.input_tokens_details?.cached_tokens ?? null;
      meta.outputTokens = res.usage?.output_tokens ?? null;
      meta.responseJson = res.output_text ?? null;
      if (res.status && res.status !== 'completed') {
        throw new ModelCallError('response status ' + res.status, meta);
      }
      if (cache?.prewarm) return { json: null, meta }; // prewarm generates no output
      return { json: JSON.parse(res.output_text), meta };
    } catch (err) {
      meta.latencyMs = meta.latencyMs || Date.now() - started;
      if (err instanceof ModelCallError) throw err;
      throw new ModelCallError(String(err instanceof Error ? err.message : err), meta);
    }
  }

  async summarize(article: ArticleInput): Promise<ModelResult<ArticleSummary>> {
    const { json, meta } = await this.call(
      this.summaryPromptVersion,
      [{ role: 'user', content: summaryUserMessage(article) }],
      'three_line_summary',
      SUMMARY_JSON_SCHEMA,
    );
    const parsed = SummarySchema.safeParse(json);
    if (!parsed.success) throw new ModelCallError('invalid summary: ' + parsed.error.message, meta);
    const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
    return { value: { lines: [clean(parsed.data.line1), clean(parsed.data.line2), clean(parsed.data.line3)] }, meta };
  }

  async estimateProbabilities(event: EventContext, news: NewsItem[], cacheKey: string): Promise<ModelResult<MarketPrediction[]>> {
    const { json, meta } = await this.call(
      this.predictionPromptVersion,
      [cachedNewsMessage(news), { role: 'user', content: eventMessage(event, new Date()) }],
      'market_predictions',
      PREDICTION_JSON_SCHEMA,
      { key: cacheKey },
    );
    return { value: validatePredictions(json, event, news, meta), meta };
  }

  // Explains an already-chosen trade (used when the prediction provider writes no reasoning).
  async explainTrade(trade: TradeToExplain, news: NewsItem[]): Promise<ModelResult<TradeExplanation>> {
    const { json, meta } = await this.call(
      this.explanationPromptVersion,
      [{ role: 'user', content: newsMessage(news) }, { role: 'user', content: tradeExplanationMessage(trade) }],
      'trade_explanation',
      EXPLANATION_JSON_SCHEMA,
    );
    const parsed = ExplanationSchema.safeParse(json);
    if (!parsed.success) throw new ModelCallError('invalid explanation: ' + parsed.error.message, meta);
    const ids = new Set(news.map((n) => n.id));
    return {
      value: {
        explanation: parsed.data.explanation.replace(/\s+/g, ' ').trim(),
        relevantArticleIds: parsed.data.relevant_article_ids.filter((id) => ids.has(id)),
      },
      meta,
    };
  }

  // Writes the shared prefix (instructions + schema + news, up to the breakpoint) to the cache
  // before the event calls fan out, so the first parallel calls don't all miss.
  async prewarm(news: NewsItem[], cacheKey: string): Promise<ModelCallMeta> {
    const { meta } = await this.call(
      this.predictionPromptVersion,
      [cachedNewsMessage(news)],
      'market_predictions',
      PREDICTION_JSON_SCHEMA,
      { key: cacheKey, prewarm: true },
    );
    return meta;
  }
}

// Shared by providers: schema check, every ticker known, no duplicates. Article ids the model
// made up are dropped. Missing tickers are allowed (those markets are recorded as failed).
export function validatePredictions(json: unknown, event: EventContext, news: NewsItem[], meta: ModelCallMeta): MarketPrediction[] {
  const parsed = PredictionSchema.safeParse(json);
  if (!parsed.success) throw new ModelCallError('invalid prediction output: ' + parsed.error.message, meta);
  const known = new Set(event.markets.map((m) => m.ticker));
  const articleIds = new Set(news.map((n) => n.id));
  const seen = new Set<string>();
  const out: MarketPrediction[] = [];
  for (const p of parsed.data.predictions) {
    if (!known.has(p.ticker)) throw new ModelCallError('prediction for unknown ticker ' + p.ticker, meta);
    if (seen.has(p.ticker)) throw new ModelCallError('duplicate prediction for ' + p.ticker, meta);
    seen.add(p.ticker);
    out.push({
      ticker: p.ticker,
      modelProbability: p.model_probability,
      confidence: p.confidence,
      reasoning: p.reasoning.trim(),
      relevantArticleIds: p.relevant_article_ids.filter((id) => articleIds.has(id)),
    });
  }
  return out;
}
