// Loads configuration: built-in defaults, overridden by config.json (optional, gitignored), with
// secrets from .env. Model names, thresholds and schedules live here, never in business logic.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });

const ModelRef = z.object({
  provider: z.string(),
  model: z.string(),
  // Milliseconds to wait after each API call finishes before this role's next call starts. Calls
  // run one at a time when set, which keeps the run under OpenAI's rate limits. 0 = no wait.
  buffer: z.number().int().min(0).default(0),
});

const Pricing = z.object({
  inputPerMTok: z.number(),
  cachedInputPerMTok: z.number(),
  outputPerMTok: z.number(),
});

const ConfigSchema = z.object({
  // PAPER simulates fills; LIVE places real orders (see src/live/mode.ts for the extra locks).
  mode: z.enum(['PAPER', 'LIVE']),
  timezone: z.string(),
  port: z.number().int(),
  host: z.string(),
  publicHost: z.string(),
  dbPath: z.string(),
  experiment: z.object({
    startingBankrollDollars: z.number().positive(),
  }),
  models: z.object({
    summary: ModelRef,
    // provider "openai" (Responses API, writes reasoning) or "openai-decisions" (Decisions API).
    prediction: ModelRef,
    // Writes the explanation for a chosen trade when the prediction provider writes none.
    explanation: ModelRef,
    // USD per million tokens, keyed by "provider/model" or just "model". Fill in from OpenAI's
    // pricing page; models without an entry are logged with an unknown cost.
    pricing: z.record(z.string(), Pricing),
  }),
  news: z.object({
    lookbackHours: z.number().positive(),
    minBodyChars: z.number().int(),
    maxBodyChars: z.number().int(),
    maxArticlesInPrompt: z.number().int().positive(),
    summaryConcurrency: z.number().int().positive(),
  }),
  markets: z.object({
    horizonHours: z.number().positive(),
    minHoursToClose: z.number().min(0),
    excludedCategories: z.array(z.string()),
  }),
  eligibility: z.object({
    maxSpread: z.number(),
    minYesAsk: z.number(),
    maxYesAsk: z.number(),
    minVolume24h: z.number(),
  }),
  strategy: z.object({
    minEvPerDollar: z.number(),
    minEdgePts: z.number(),
    minConfidence: z.number(),
  }),
  prediction: z.object({
    concurrency: z.number().int().positive(),
    maxCallsPerRun: z.number().int().positive(),
    // Decisions API: markets per call (2 questions each); larger events are split.
    decisionsMaxMarketsPerCall: z.number().int().positive(),
  }),
  schedule: z.object({
    enabled: z.boolean(),
    dailyRun: z.string(),
    resolve: z.string(),
    snapshot: z.string(),
  }),
  kalshi: z.object({
    // Used by LIVE only: which Kalshi to trade on. PAPER always reads production market data.
    environment: z.enum(['demo', 'production']),
    baseUrl: z.string(),
    demoBaseUrl: z.string(),
    minIntervalMs: z.number().int().min(0),
  }),
  auth: z.object({
    loginMaxAttempts: z.number().int().positive(),
    loginWindowMinutes: z.number().positive(),
    sessionMonths: z.number().int().positive(),
  }),
});

export type Config = z.infer<typeof ConfigSchema>;

export const DEFAULTS: Config = {
  mode: 'PAPER',
  timezone: 'America/New_York',
  port: 8090,
  host: '127.0.0.1',
  publicHost: 'paper.kalshi.elliscode.com', // live instance: kalshi.elliscode.com
  dbPath: 'data/kalshi.db',
  experiment: { startingBankrollDollars: 10 },
  models: {
    summary: { provider: 'openai', model: 'gpt-6-luna', buffer: 0 },
    prediction: { provider: 'openai', model: 'gpt-6-luna', buffer: 0 },
    explanation: { provider: 'openai', model: 'gpt-6-luna', buffer: 0 },
    pricing: {
      // Decisions API: $0.10 per million input tokens, no output charge (guide, 2026-10). Cached
      // input is priced at the full rate until bills show otherwise.
      'openai-decisions/gpt-6-luna': { inputPerMTok: 0.1, cachedInputPerMTok: 0.1, outputPerMTok: 0 },
    },
  },
  news: {
    lookbackHours: 24,
    minBodyChars: 500,
    maxBodyChars: 8000,
    maxArticlesInPrompt: 300,
    summaryConcurrency: 4,
  },
  markets: { horizonHours: 24, minHoursToClose: 1, excludedCategories: ['Sports'] },
  // 20-80% only: keeps the model's long-shot overconfidence out of trades.
  eligibility: { maxSpread: 0.1, minYesAsk: 0.2, maxYesAsk: 0.8, minVolume24h: 1 },
  strategy: { minEvPerDollar: 0.05, minEdgePts: 5, minConfidence: 0.5 },
  prediction: { concurrency: 4, maxCallsPerRun: 250, decisionsMaxMarketsPerCall: 20 },
  schedule: {
    enabled: true,
    dailyRun: '0 10 * * *',
    resolve: '*/15 * * * *',
    snapshot: '5 * * * *',
  },
  kalshi: {
    environment: 'demo',
    baseUrl: 'https://api.elections.kalshi.com/trade-api/v2',
    demoBaseUrl: 'https://external-api.demo.kalshi.co/trade-api/v2',
    minIntervalMs: 200,
  },
  auth: { loginMaxAttempts: 2, loginWindowMinutes: 60, sessionMonths: 4 },
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) return (override === undefined ? base : override) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) out[k] = deepMerge((base as Record<string, unknown>)[k], v);
  return out as T;
}

let cached: Config | null = null;

export function loadConfig(file = path.join(ROOT, 'config.json')): Config {
  if (cached) return cached;
  const override = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  cached = ConfigSchema.parse(deepMerge(DEFAULTS, override));
  return cached;
}

export function resolveFromRoot(p: string): string {
  return path.isAbsolute(p) ? p : path.join(ROOT, p);
}

export const secrets = {
  get openaiApiKey(): string | undefined {
    return process.env.OPENAI_API_KEY || undefined;
  },
  get tradeFeedKey(): string | undefined {
    return process.env.TRADE_FEED_KEY || undefined;
  },
  get kalshiKeyId(): string | undefined {
    return process.env.KALSHI_API_KEY_ID || undefined;
  },
  get kalshiPrivateKeyPath(): string | undefined {
    return process.env.KALSHI_PRIVATE_KEY_PATH || undefined;
  },
  // Second switch for LIVE, separate from config.json.
  get liveTradingEnabled(): boolean {
    return process.env.KALSHI_LIVE_TRADING === 'enabled';
  },
  // Extra switch required to trade on production (real money) rather than demo.
  get productionConfirmed(): boolean {
    return process.env.KALSHI_PRODUCTION === 'yes-real-money';
  },
};

// Market data and trading base URL for this configuration. PAPER always uses production market
// data (real prices); LIVE uses the environment it trades on, so demo orders match demo markets.
export function kalshiBaseUrl(cfg: Config): string {
  if (cfg.mode === 'LIVE' && cfg.kalshi.environment === 'demo') return cfg.kalshi.demoBaseUrl;
  return cfg.kalshi.baseUrl;
}
