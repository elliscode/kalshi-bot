import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApp } from '../src/api/server.ts';
import { createAuth, isPrivateIp } from '../src/auth/auth.ts';
import { ensureExperiment } from '../src/paper/bankroll.ts';
import { PaperExecutionService } from '../src/execution/PaperExecutionService.ts';
import { decision, testConfig, testDb } from './helpers.ts';

const cfg = testConfig({ publicHost: 'invalid.invalid' });
const db = testDb();
ensureExperiment(db, cfg);
new PaperExecutionService(db).record(decision());
const auth = createAuth(db, cfg);
let base = '';
let server: ReturnType<ReturnType<typeof createApp>['listen']>;

before(async () => {
  server = createApp(db, cfg, auth).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
after(() => {
  server.close();
  auth.stop();
});

function cookies(res: Response): string {
  return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

async function loginFlow(): Promise<{ cookie: string; csrf: string }> {
  const logged: string[] = [];
  const orig = console.log;
  console.log = (m: string) => logged.push(String(m));
  let page: Response;
  try {
    page = await fetch(base + '/');
  } finally {
    console.log = orig;
  }
  assert.match(await page.text(), /8-digit code/);
  const code = /code (\d{8})/.exec(logged.join('\n'))![1];
  const res = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies(page) },
    body: JSON.stringify({ code }),
  });
  assert.equal(res.status, 200);
  const cookie = cookies(res).split('; ').filter((c) => c.startsWith('kalshi_session=')).join('; ');
  const home = await (await fetch(base + '/', { headers: { cookie } })).text();
  const csrf = /name="csrf" content="([A-Za-z0-9]{128})"/.exec(home)![1];
  return { cookie, csrf };
}

test('private/LAN addresses count as home', () => {
  assert.ok(isPrivateIp('192.168.0.5'));
  assert.ok(isPrivateIp('::ffff:10.0.0.2'));
  assert.ok(!isPrivateIp('8.8.8.8'));
});

test('login with the logged code, then API needs session + CSRF', async () => {
  const quiet = console.log;
  console.log = () => {};
  try {
    assert.equal((await fetch(base + '/api/summary')).status, 401);
  } finally {
    console.log = quiet;
  }
  const { cookie, csrf } = await loginFlow();
  const ok = await fetch(base + '/api/summary', { headers: { cookie, 'X-CSRF-Token': csrf } });
  assert.equal(ok.status, 200);
  const s = await ok.json();
  assert.equal(s.balance, 100000 - 9500);
  assert.equal(s.positions[0].ticker, 'KXTEST-1');
  console.log = () => {};
  try {
    assert.equal((await fetch(base + '/api/summary', { headers: { cookie } })).status, 401);
  } finally {
    console.log = quiet;
  }
  for (const path of ['/api/bankroll/history', '/api/news', '/api/candidates', '/api/trades', '/api/runs', '/api/analytics']) {
    assert.equal((await fetch(base + path, { headers: { cookie, 'X-CSRF-Token': csrf } })).status, 200, path);
  }
});

test('trade feed labels paper trades', async () => {
  const xml = await (await fetch(base + '/feed.xml')).text();
  assert.match(xml, /PAPER TRADE — NOT A REAL KALSHI ORDER/);
  assert.match(xml, /paper-trade-1-opened/);
});
