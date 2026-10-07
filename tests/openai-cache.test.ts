import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EventContext, NewsItem } from '../src/models/PredictionModel.ts';
import { OpenAiModel } from '../src/models/providers/openai.ts';

// Captures requests instead of calling OpenAI.
function stubbed() {
  const model = new OpenAiModel('gpt-6-luna', 'sk-test');
  const requests: any[] = [];
  (model as any).client = {
    responses: {
      create: async (req: any) => {
        requests.push(req);
        const tickers = req.input.length > 1 ? [...req.input[1].content.matchAll(/^- ticker: (\S+)/gm)].map((m: string[]) => m[1]) : [];
        return {
          status: 'completed', model: req.model, usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1 },
          output_text: req.prompt_cache_options?.prewarm ? '' : JSON.stringify({
            predictions: tickers.map((t: string) => ({ ticker: t, model_probability: 0.5, confidence: 0.1, reasoning: 'x', relevant_article_ids: [] })),
          }),
        };
      },
    },
  };
  return { model, requests };
}

const news: NewsItem[] = [{ id: 'a1', title: 'T', source: 'S', publishedAt: null, summary: 'one\ntwo\nthree' }];
const event = (t: string): EventContext => ({
  eventTicker: 'EV-' + t, title: 'Event ' + t, subTitle: '', category: 'Economics',
  markets: [{ ticker: t, title: 'M', yesSubTitle: '', rules: 'r', closeTime: null, marketProbability: 0.5, yesBid: 0.49, yesAsk: 0.51 }],
});

test('prewarm and every event call share the cached prefix up to the explicit breakpoint', async () => {
  const { model, requests } = stubbed();
  await model.prewarm(news, 'k1');
  await model.estimateProbabilities(event('A'), news, 'k1');
  await model.estimateProbabilities(event('B'), news, 'k1');
  const [warm, a, b] = requests;
  assert.deepEqual(warm.prompt_cache_options, { mode: 'explicit', ttl: '30m', prewarm: true });
  assert.deepEqual(a.prompt_cache_options, { mode: 'explicit', ttl: '30m' });
  assert.deepEqual(a.input[0].content[0].prompt_cache_breakpoint, { mode: 'explicit' });
  for (const r of [a, b]) {
    // Everything that forms the prefix is identical to the prewarm request.
    assert.equal(r.model, warm.model);
    assert.equal(r.instructions, warm.instructions);
    assert.deepEqual(r.text, warm.text);
    assert.deepEqual(r.input[0], warm.input[0]);
  }
  assert.equal(warm.input.length, 1);
  assert.notDeepEqual(a.input[1], b.input[1]); // only the event part differs
});

test('summaries do not request prompt caching', async () => {
  const { model, requests } = stubbed();
  await model.summarize({ id: 1, title: 'T', source: 'S', publishedAt: null, body: 'b' }).catch(() => {});
  assert.equal(requests[0].prompt_cache_options, undefined);
});
