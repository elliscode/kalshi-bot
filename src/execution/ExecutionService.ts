// The execution layer is the only part that differs between PAPER and LIVE: everything up to the
// trade decision (news, predictions, ranking, tier sizing) is identical in both modes.
export interface TradeDecision {
  runId: string;
  ticker: string;
  eventTicker: string;
  marketQuestion: string;
  closeTime: string | null;
  expectedResolutionAt: string | null;
  direction: 'YES' | 'NO';
  contracts: number;
  contractPrice: number; // modelled average fill price, ticks
  limitPrice: number; // worst price per contract the strategy accepted (direction's side), ticks
  cost: number;
  estimatedFees: number;
  betAmount: number;
  marketProbability: number;
  modelProbability: number;
  probabilityEdgePts: number;
  modelConfidence: number;
  estimatedGrossPayout: number;
  estimatedNetProfit: number;
  expectedValue: number;
  reasoning: string;
  newsArticleIds: number[];
  modelProvider: string;
  modelName: string;
  promptVersion: string;
  predictionId: number | null;
  snapshotId: number | null;
  orderbookJson: string | null;
}

export type OpenResult =
  | { tradeId: number }
  // tryNext: the strategy may try its next candidate (e.g. this order simply didn't fill).
  | { tradeId: null; reason: string; tryNext: boolean };

export interface ExecutionService {
  readonly mode: 'PAPER' | 'LIVE';
  open(decision: TradeDecision, now?: Date): Promise<OpenResult>;
}
