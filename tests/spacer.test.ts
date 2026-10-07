import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CallSpacer } from '../src/models/spacer.ts';
import { sleep } from '../src/time.ts';

test('calls run one at a time with the buffer after each, however long the call took', async () => {
  const spacer = new CallSpacer(50);
  const t0 = Date.now();
  const starts: number[] = [];
  const call = (ms: number) => () => { starts.push(Date.now() - t0); return sleep(ms); };
  // Started together, as the prediction pool does.
  await Promise.all([spacer.run(call(10)), spacer.run(call(40)), spacer.run(call(0))]);
  assert.ok(starts[0] < 20);
  assert.ok(starts[1] >= 10 + 50 - 2, 'second call waits for the first call plus the buffer: ' + starts[1]);
  assert.ok(starts[2] >= 10 + 50 + 40 + 50 - 4, 'third waits for both calls and both buffers: ' + starts[2]);
});

test('a failed call still gets its buffer; 0 means no queueing', async () => {
  const spacer = new CallSpacer(50);
  const t0 = Date.now();
  await assert.rejects(spacer.run(async () => { throw new Error('429'); }));
  let started = 0;
  await spacer.run(async () => { started = Date.now() - t0; });
  assert.ok(started >= 48);
  const none = new CallSpacer(0);
  const order: string[] = [];
  await Promise.all([none.run(async () => { await sleep(20); order.push('slow'); }), none.run(async () => { order.push('fast'); })]);
  assert.deepEqual(order, ['fast', 'slow']);
});
