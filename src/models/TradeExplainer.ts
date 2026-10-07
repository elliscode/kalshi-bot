// Writes the explanation for a chosen trade when the prediction provider doesn't write reasoning
// (the Decisions API returns only probabilities). The explanation is written after the decision,
// so it is stored and shown labelled as such.
import type { NewsItem } from './PredictionModel.ts';
import type { TradeToExplain } from './prompts.ts';
import type { ModelResult } from './types.ts';

export const AFTER_THE_DECISION = 'Explanation (written after the decision): ';

export interface TradeExplanation {
  explanation: string;
  relevantArticleIds: string[];
}

export interface TradeExplainer {
  readonly provider: string;
  readonly model: string;
  readonly explanationPromptVersion: string;
  explainTrade(trade: TradeToExplain, news: NewsItem[]): Promise<ModelResult<TradeExplanation>>;
}
