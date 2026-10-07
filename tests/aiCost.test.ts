import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aiCost } from '../src/api/queries.ts';
import { recordModelRun } from '../src/models/record.ts';
import type { ModelCallMeta } from '../src/models/types.ts';
import { testDb } from './helpers.ts';

const pricing = { 'gpt-x': { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 2 } };
const meta = (inputTokens: number | null, outputTokens: number | null): ModelCallMeta => ({
  provider: 'openai', model: 'gpt-x', modelVersion: null, promptVersion: 'P1', requestHash: 'h', requestJson: '{}',
  responseJson: null, inputTokens, cachedInputTokens: 0, outputTokens, latencyMs: 1,
});

test('AI cost totals every call, by run and role; failed calls are counted as unpriced', () => {
  const db = testDb();
  db.prepare(`INSERT INTO strategy_runs (run_id, started_at, status) VALUES ('2026-10-01-001', '2026-10-01T15:00:00Z', 'ok'),
    ('2026-10-02-001', '2026-10-02T15:00:00Z', 'ok')`).run();
  recordModelRun(db, '2026-10-01-001', 'summary', meta(1_000_000, 0), null, pricing); // $1
  recordModelRun(db, '2026-10-02-001', 'prediction', meta(1_000_000, 500_000), null, pricing); // $2
  recordModelRun(db, '2026-10-02-001', 'prediction', meta(null, null), '429 rate limit', pricing); // no usage
  const c = aiCost(db);
  assert.equal(c.total.calls, 3);
  assert.equal(c.total.unpriced, 1);
  assert.ok(Math.abs(c.total.usd - 3) < 1e-9);
  assert.equal(c.lastRun?.runId, '2026-10-02-001');
  assert.ok(Math.abs(c.lastRun!.usd - 2) < 1e-9);
  assert.ok(Math.abs(c.perRun! - 1.5) < 1e-9);
  assert.deepEqual((c.byRole as { role: string; calls: number }[]).map((r) => [r.role, r.calls]), [['prediction', 2], ['summary', 1]]);
});
