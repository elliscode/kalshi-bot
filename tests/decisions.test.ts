import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runDaily } from '../src/jobs/dailyRun.ts';
import { PaperExecutionService } from '../src/execution/PaperExecutionService.ts';
import type { EventContext, NewsItem } from '../src/models/PredictionModel.ts';
import { FakeModel } from '../src/models/providers/fake.ts';
import {
  NO_WRITTEN_REASONING, OpenAiDecisionsModel, type DecisionsRequest, type DecisionsResponse,
} from '../src/models/providers/openaiDecisions.ts';
import { estimateCostUsd } from '../src/models/record.ts';
import { AFTER_THE_DECISION } from '../src/models/TradeExplainer.ts';
import { ModelCallError } from '../src/models/types.ts';
import { openTrades } from '../src/paper/trades.ts';
import { FakeIngestor, FakeKalshi, article, rawMarket, testConfig, testDb } from './helpers.ts';

const news: NewsItem[] = [{ id: 'a1', title: 'Diesel prices stay high', source: 'CNBC', publishedAt: null, summary: 'one\ntwo\nthree' }];

function event(n: number): EventContext {
  return {
    eventTicker: 'EV', title: 'Diesel', subTitle: '', category: 'Economics',
    markets: Array.from({ length: n }, (_, i) => ({
      ticker: 'KXDIESEL-T' + i, title: 'Diesel above $6.' + i, yesSubTitle: 'Above $6.' + i, rules: 'r',
      closeTime: null, marketProbability: 0.5, yesBid: 0.49, yesAsk: 0.51,
    })),
  };
}

// Stub client: answers every question; `answer` decides each one.
function stub(answer: (q: DecisionsRequest['questions'][number]) => DecisionsResponse['answers'][number]) {
  const requests: DecisionsRequest[] = [];
  const client = {
    decisions: {
      create: async (req: DecisionsRequest): Promise<DecisionsResponse> => {
        requests.push(req);
        return {
          answers: req.questions.map(answer),
          model: 'gpt-6-luna',
          usage: { input_tokens: 1000, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } },
        };
      },
    },
  };
  return { requests, model: new OpenAiDecisionsModel('gpt-6-luna', undefined, 20, client) };
}

const typical = (q: DecisionsRequest['questions'][number]) =>
  q.type === 'predicate' ? { type: 'predicate', name: q.name, probability: 0.62 } : { type: 'score', name: q.name, score: 1.5 };

test('request: user-only input (guidance, news, event) and two questions per market', async () => {
  const { requests, model } = stub(typical);
  await model.estimateProbabilities(event(3), news);
  const r = requests[0];
  assert.equal(r.model, 'gpt-6-luna');
  assert.deepEqual(r.input.map((m) => m.role), ['user', 'user', 'user']);
  assert.match(r.input[0].content, /calibrated forecaster/);
  assert.match(r.input[1].content, /\[a1\] Diesel prices stay high/);
  assert.match(r.input[2].content, /ticker: KXDIESEL-T2/);
  assert.deepEqual(r.questions.map((q) => q.type + ':' + q.name), ['predicate:p0', 'score:c0', 'predicate:p1', 'score:c1', 'predicate:p2', 'score:c2']);
  assert.match(r.questions[0].instructions, /KXDIESEL-T0 resolves YES/);
  assert.match(r.questions[0].instructions, /YES means "Above \$6.0"/);
  const score = r.questions[1];
  assert.ok(score.type === 'score');
  assert.deepEqual(score.levels.map((l) => l.label), ['none', 'weak', 'moderate', 'strong']);
});

test('answers map back to tickers; evidence score becomes confidence 0..1', async () => {
  const scores = [0, 1.5, 3];
  const { model } = stub((q) => q.type === 'predicate'
    ? { type: 'predicate', name: q.name, probability: 0.1 * (Number(q.name.slice(1)) + 1) }
    : { type: 'score', name: q.name, score: scores[Number(q.name.slice(1))] });
  const { value, meta } = await model.estimateProbabilities(event(3), news);
  assert.deepEqual(value.map((p) => [p.ticker, Number(p.modelProbability.toFixed(2)), p.confidence]),
    [['KXDIESEL-T0', 0.1, 0], ['KXDIESEL-T1', 0.2, 0.5], ['KXDIESEL-T2', 0.3, 1]]);
  assert.equal(value[0].reasoning, NO_WRITTEN_REASONING);
  assert.deepEqual(value[0].relevantArticleIds, []);
  assert.equal(meta.provider, 'openai-decisions');
  assert.equal(meta.promptVersion, 'MARKET_PREDICTION_DECISIONS_V1');
  assert.equal(meta.inputTokens, 1000);
});

test('a refusal leaves only that market unpredicted; a missing score means zero confidence', async () => {
  const { model } = stub((q) => q.name === 'p1' ? { type: 'refusal', name: 'p1' }
    : q.name === 'c0' ? { type: 'refusal', name: 'c0' } : typical(q));
  const { value } = await model.estimateProbabilities(event(3), news);
  assert.deepEqual(value.map((p) => p.ticker), ['KXDIESEL-T0', 'KXDIESEL-T2']);
  assert.equal(value[0].confidence, 0);
});

test('an out-of-range probability fails the event', async () => {
  const { model } = stub((q) => q.type === 'predicate' ? { type: 'predicate', name: q.name, probability: 1.4 } : typical(q));
  await assert.rejects(model.estimateProbabilities(event(1), news), ModelCallError);
});

test('large events are split into several calls and the bookkeeping is merged', async () => {
  const s = stub(typical);
  const model = new OpenAiDecisionsModel('gpt-6-luna', undefined, 2, { decisions: { create: async (r: DecisionsRequest) => {
    s.requests.push(r);
    return { answers: r.questions.map(typical), usage: { input_tokens: 1000, output_tokens: 10 } };
  } } });
  const { value, meta } = await model.estimateProbabilities(event(5), news);
  assert.equal(s.requests.length, 3);
  assert.deepEqual(s.requests.map((r) => r.questions.length), [4, 4, 2]);
  assert.equal(value.length, 5);
  assert.equal(meta.inputTokens, 3000);
});

test('cost: Decisions pricing is looked up by provider/model before model', () => {
  const pricing = testConfig().models.pricing;
  const meta = (provider: string) => ({
    provider, model: 'gpt-6-luna', modelVersion: null, promptVersion: 'x', requestHash: '', requestJson: '', responseJson: null,
    inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 1_000_000, latencyMs: 0,
  });
  assert.equal(estimateCostUsd(meta('openai-decisions'), pricing), 0.1); // no output charge
  assert.equal(estimateCostUsd(meta('openai'), { ...pricing, 'gpt-6-luna': { inputPerMTok: 0.1, cachedInputPerMTok: 0.01, outputPerMTok: 0.5 } }), 0.6);
});

// --- the explanation step -------------------------------------------------------------------------

function pipeline(model: FakeModel, explainer: FakeModel | undefined) {
  const db = testDb();
  return {
    db,
    run: () => runDaily({
      db, cfg: testConfig(), kalshi: new FakeKalshi([rawMarket()]), ingestor: new FakeIngestor([article(1)]),
      newsModel: model, predictionModel: model, explainer, executor: new PaperExecutionService(db), fetchPages: false, echo: false,
    }),
  };
}
const edge = { predict: () => ({ modelProbability: 0.55, confidence: 0.8 }) };

test('without written reasoning, the trade gets a labelled explanation and its citations', async () => {
  const p = pipeline(new FakeModel({ ...edge, writesReasoning: false }), new FakeModel());
  assert.equal((await p.run()).decision, 'TRADE');
  const t = openTrades(p.db)[0];
  assert.equal(t.reasoning, AFTER_THE_DECISION + 'Fake explanation for KXTEST-1.');
  assert.notEqual(JSON.parse(t.news_article_ids).length, 0);
  const role = p.db.prepare("SELECT COUNT(*) AS n FROM model_runs WHERE role = 'explanation'").get() as { n: number };
  assert.equal(role.n, 1);
});

test('a failed explanation still trades, with a labelled placeholder', async () => {
  const p = pipeline(new FakeModel({ ...edge, writesReasoning: false }), new FakeModel({ failExplanations: true }));
  assert.equal((await p.run()).decision, 'TRADE');
  assert.equal(openTrades(p.db)[0].reasoning, AFTER_THE_DECISION + '(explanation unavailable)');
});

test('a provider that writes reasoning keeps it and makes no explanation call', async () => {
  const p = pipeline(new FakeModel(edge), new FakeModel({ failExplanations: true }));
  await p.run();
  assert.equal(openTrades(p.db)[0].reasoning, 'Fake prediction.');
  const role = p.db.prepare("SELECT COUNT(*) AS n FROM model_runs WHERE role = 'explanation'").get() as { n: number };
  assert.equal(role.n, 0);
});
