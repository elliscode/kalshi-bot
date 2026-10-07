// What every model call records, success or failure (stored in model_runs).
export interface ModelCallMeta {
  provider: string;
  model: string;
  modelVersion: string | null;
  promptVersion: string;
  requestHash: string;
  requestJson: string;
  responseJson: string | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
}

export class ModelCallError extends Error {
  meta: ModelCallMeta;
  constructor(message: string, meta: ModelCallMeta) {
    super(message);
    this.name = 'ModelCallError';
    this.meta = meta;
  }
}

export interface ModelResult<T> {
  value: T;
  meta: ModelCallMeta;
}
