// Prediction provider on OpenAI's Decisions API (POST /v1/decisions, gpt-6-luna only). It gets the
// same evidence as the Responses provider (news + event) and asks two typed questions per market:
//   p<i>  predicate  -> calibrated probability the market resolves YES
//   c<i>  score      -> evidence level none/weak/moderate/strong -> confidence 0..1
// The API writes no reasoning, so predictions carry a placeholder and the chosen trade gets an
// explanation from a TradeExplainer (see src/models/TradeExplainer.ts).
import crypto from 'node:crypto';
import OpenAI from 'openai';
import type { EventContext, MarketContext, MarketPrediction, NewsItem, PredictionModel } from '../PredictionModel.ts';
import {
  MARKET_PREDICTION_DECISIONS_PROMPT, eventMessage, fillTemplate, newsMessage, promptSections,
} from '../prompts.ts';
import { ModelCallError, type ModelCallMeta, type ModelResult } from '../types.ts';
import { CallSpacer } from '../spacer.ts';

export const NO_WRITTEN_REASONING = '(Decisions API: no written reasoning)';

type Question =
  | { type: 'predicate'; name: string; instructions: string }
  | { type: 'score'; name: string; instructions: string; levels: { label: string; description?: string }[] };

export interface DecisionsRequest {
  model: string;
  input: { role: 'user'; content: string }[];
  questions: Question[];
}

type Answer = { type: string; name: string | null; probability?: number; score?: number };

export interface DecisionsResponse {
  answers: Answer[];
  model?: string;
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
}

// The part of the OpenAI client this provider uses (stubbed in tests).
export interface DecisionsClient {
  decisions: { create(body: DecisionsRequest): Promise<DecisionsResponse> };
}

function parseLevels(text: string): { label: string; description: string }[] {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const i = l.indexOf(':');
    return { label: l.slice(0, i).trim(), description: l.slice(i + 1).trim() };
  });
}

export class OpenAiDecisionsModel implements PredictionModel {
  readonly provider = 'openai-decisions';
  readonly model: string;
  readonly predictionPromptVersion = MARKET_PREDICTION_DECISIONS_PROMPT;
  readonly writesReasoning = false;
  private readonly client: DecisionsClient;
  private readonly maxMarketsPerCall: number;
  private readonly spacer: CallSpacer;

  constructor(model: string, apiKey: string | undefined, maxMarketsPerCall: number, client?: DecisionsClient, bufferMs = 0) {
    if (!client && !apiKey) throw new Error('OPENAI_API_KEY is not set (see .env.example)');
    this.model = model;
    this.spacer = new CallSpacer(bufferMs);
    this.maxMarketsPerCall = maxMarketsPerCall;
    this.client = client ?? (new OpenAI({ apiKey, maxRetries: 3, timeout: 120000 }) as unknown as DecisionsClient);
  }

  buildRequest(event: EventContext, markets: MarketContext[], news: NewsItem[]): DecisionsRequest {
    const sections = promptSections(this.predictionPromptVersion);
    const levels = parseLevels(sections.evidence_levels);
    const questions: Question[] = [];
    markets.forEach((m, i) => {
      const values = { ticker: m.ticker, title: m.title, yes_means: m.yesSubTitle ? ', YES means "' + m.yesSubTitle + '"' : '' };
      questions.push({ type: 'predicate', name: 'p' + i, instructions: fillTemplate(sections.probability_question, values) });
      questions.push({ type: 'score', name: 'c' + i, instructions: fillTemplate(sections.evidence_question, values), levels });
    });
    return {
      model: this.model,
      input: [
        { role: 'user', content: sections.guidance },
        { role: 'user', content: newsMessage(news) },
        { role: 'user', content: eventMessage({ ...event, markets }, new Date()) },
      ],
      questions,
    };
  }

  // One request per chunk of an event's markets (normally one).
  async estimateProbabilities(event: EventContext, news: NewsItem[]): Promise<ModelResult<MarketPrediction[]>> {
    const out: MarketPrediction[] = [];
    let meta: ModelCallMeta | null = null;
    for (let i = 0; i < event.markets.length; i += this.maxMarketsPerCall) {
      const chunk = event.markets.slice(i, i + this.maxMarketsPerCall);
      const res = await this.call(this.buildRequest(event, chunk, news));
      meta = meta ? mergeMeta(meta, res.meta) : res.meta;
      out.push(...this.parse(chunk, res.response, res.meta));
    }
    return { value: out, meta: meta! };
  }

  // Maps answers back to tickers. A refused or missing answer leaves that market unpredicted.
  parse(markets: MarketContext[], response: DecisionsResponse, meta: ModelCallMeta): MarketPrediction[] {
    const levelCount = parseLevels(promptSections(this.predictionPromptVersion).evidence_levels).length;
    const byName = new Map(response.answers.filter((a) => a.name).map((a) => [a.name!, a]));
    const out: MarketPrediction[] = [];
    markets.forEach((m, i) => {
      const p = byName.get('p' + i);
      const c = byName.get('c' + i);
      if (!p || p.type !== 'predicate' || typeof p.probability !== 'number') return;
      if (p.probability < 0 || p.probability > 1) throw new ModelCallError('probability out of range for ' + m.ticker, meta);
      const confidence = c && c.type === 'score' && typeof c.score === 'number'
        ? Math.min(1, Math.max(0, c.score / (levelCount - 1)))
        : 0; // no evidence answer: treat as no confidence
      out.push({ ticker: m.ticker, modelProbability: p.probability, confidence, reasoning: NO_WRITTEN_REASONING, relevantArticleIds: [] });
    });
    return out;
  }

  private async call(request: DecisionsRequest): Promise<{ response: DecisionsResponse; meta: ModelCallMeta }> {
    const requestJson = JSON.stringify(request);
    const meta: ModelCallMeta = {
      provider: this.provider,
      model: this.model,
      modelVersion: null,
      promptVersion: this.predictionPromptVersion,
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
      const response = await this.spacer.run(() => {
        started = Date.now(); // latency excludes time queued behind the buffer
        return this.client.decisions.create(request);
      });
      meta.latencyMs = Date.now() - started;
      meta.modelVersion = response.model ?? null;
      meta.responseJson = JSON.stringify(response.answers);
      meta.inputTokens = response.usage?.input_tokens ?? null;
      meta.cachedInputTokens = response.usage?.input_tokens_details?.cached_tokens ?? null;
      meta.outputTokens = response.usage?.output_tokens ?? null;
      return { response, meta };
    } catch (err) {
      meta.latencyMs = Date.now() - started;
      throw new ModelCallError(String(err instanceof Error ? err.message : err), meta);
    }
  }
}

// Combines the bookkeeping of a split event into one model_runs row.
function mergeMeta(a: ModelCallMeta, b: ModelCallMeta): ModelCallMeta {
  const add = (x: number | null, y: number | null) => (x === null && y === null ? null : (x ?? 0) + (y ?? 0));
  return {
    ...a,
    requestJson: '[' + a.requestJson + ',' + b.requestJson + ']',
    responseJson: '[' + (a.responseJson ?? 'null') + ',' + (b.responseJson ?? 'null') + ']',
    requestHash: crypto.createHash('sha256').update(a.requestHash + b.requestHash).digest('hex'),
    inputTokens: add(a.inputTokens, b.inputTokens),
    cachedInputTokens: add(a.cachedInputTokens, b.cachedInputTokens),
    outputTokens: add(a.outputTokens, b.outputTokens),
    latencyMs: a.latencyMs + b.latencyMs,
  };
}
