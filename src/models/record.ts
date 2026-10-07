// Stores every model call (successful or not) in model_runs, with an estimated cost.
import type { Config } from '../config/config.ts';
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import type { ModelCallMeta } from './types.ts';

export function estimateCostUsd(meta: ModelCallMeta, pricing: Config['models']['pricing']): number | null {
  const p = pricing[meta.provider + '/' + meta.model] ?? pricing[meta.model];
  if (!p || meta.inputTokens === null || meta.outputTokens === null) return null;
  const cached = meta.cachedInputTokens ?? 0;
  return ((meta.inputTokens - cached) * p.inputPerMTok + cached * p.cachedInputPerMTok + meta.outputTokens * p.outputPerMTok) / 1e6;
}

export function recordModelRun(
  db: DB,
  runId: string | null,
  role: 'summary' | 'prediction' | 'prewarm' | 'explanation',
  meta: ModelCallMeta,
  error: string | null,
  pricing: Config['models']['pricing'],
): number {
  const r = db.prepare(`INSERT INTO model_runs (run_id, role, provider, model, model_version, prompt_version, request_hash,
      request_json, response_json, input_tokens, cached_input_tokens, output_tokens, cost_usd, latency_ms, error, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    runId, role, meta.provider, meta.model, meta.modelVersion, meta.promptVersion, meta.requestHash, meta.requestJson,
    meta.responseJson, meta.inputTokens, meta.cachedInputTokens, meta.outputTokens, estimateCostUsd(meta, pricing),
    meta.latencyMs, error, nowIso(),
  );
  return Number(r.lastInsertRowid);
}
