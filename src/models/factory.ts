// Builds the configured model for each role. Adding a provider means a new file in providers/
// and a case here; nothing else changes.
import type { Config } from '../config/config.ts';
import { secrets } from '../config/config.ts';
import type { NewsModel } from './NewsModel.ts';
import type { PredictionModel } from './PredictionModel.ts';
import { FakeModel } from './providers/fake.ts';
import { OpenAiModel } from './providers/openai.ts';
import { OpenAiDecisionsModel } from './providers/openaiDecisions.ts';
import type { TradeExplainer } from './TradeExplainer.ts';

function build(provider: string, model: string): OpenAiModel | FakeModel {
  switch (provider) {
    case 'openai':
      return new OpenAiModel(model, secrets.openaiApiKey);
    case 'fake':
      return new FakeModel();
    default:
      throw new Error('Unknown model provider ' + provider + ' for this role');
  }
}

export function newsModelFromConfig(cfg: Config): NewsModel {
  return build(cfg.models.summary.provider, cfg.models.summary.model);
}

// `providerOverride` (cli: run --prediction-provider) swaps the provider for one run.
export function predictionModelFromConfig(cfg: Config, providerOverride?: string): PredictionModel {
  const provider = providerOverride ?? cfg.models.prediction.provider;
  if (provider === 'openai-decisions') {
    return new OpenAiDecisionsModel(cfg.models.prediction.model, secrets.openaiApiKey, cfg.prediction.decisionsMaxMarketsPerCall);
  }
  return build(provider, cfg.models.prediction.model);
}

export function explainerFromConfig(cfg: Config): TradeExplainer {
  return build(cfg.models.explanation.provider, cfg.models.explanation.model);
}
