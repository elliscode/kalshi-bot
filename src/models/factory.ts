// Builds the configured model for each role. Adding a provider means a new file in providers/
// and a case here; nothing else changes.
import type { Config } from '../config/config.ts';
import { secrets } from '../config/config.ts';
import type { NewsModel } from './NewsModel.ts';
import type { PredictionModel } from './PredictionModel.ts';
import { FakeModel } from './providers/fake.ts';
import { OpenAiModel } from './providers/openai.ts';

function build(provider: string, model: string): NewsModel & PredictionModel {
  switch (provider) {
    case 'openai':
      return new OpenAiModel(model, secrets.openaiApiKey);
    case 'fake':
      return new FakeModel();
    default:
      throw new Error('Unknown model provider ' + provider);
  }
}

export function newsModelFromConfig(cfg: Config): NewsModel {
  return build(cfg.models.summary.provider, cfg.models.summary.model);
}

export function predictionModelFromConfig(cfg: Config): PredictionModel {
  return build(cfg.models.prediction.provider, cfg.models.prediction.model);
}
