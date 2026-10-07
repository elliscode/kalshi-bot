import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { canonicalizeUrl } from '../src/news/dedupe.ts';
import { enabledFeeds } from '../src/news/feeds.ts';
import { ingestFeeds } from '../src/news/ingest.ts';
import { RssFeedIngestor } from '../src/news/RssFeedIngestor.ts';
import { FakeIngestor, article, testDb } from './helpers.ts';

const since = new Date('2026-10-05T00:00:00Z');
const fixture = (f: string) => fs.readFileSync(new URL('./fixtures/' + f, import.meta.url), 'utf8');

test('RSS 2.0: content:encoded, date filter, relative links, missing links', async () => {
  const items = await new RssFeedIngestor().parse(fixture('rss2.xml'), 'https://news.example.com/feed.xml', since);
  assert.equal(items.length, 2);
  const [fed, undated] = items;
  assert.equal(fed.title, 'Fed holds rates steady');
  assert.equal(fed.guid, 'fed-2026-10-06');
  assert.equal(fed.publishedAt, '2026-10-06T14:00:00.000Z');
  assert.equal(fed.bodyText, 'The Federal Reserve held rates steady on Tuesday.Officials signalled patience.');
  assert.equal(fed.canonicalUrl, 'https://news.example.com/2026/10/06/fed');
  assert.equal(undated.url, 'https://news.example.com/2026/10/06/undated');
  assert.equal(undated.publishedAt, null);
  assert.equal(undated.bodyText, 'Encoded & escaped HTML.');
});

test('Atom: id as guid, html title, summary body', async () => {
  const [oil] = await new RssFeedIngestor().parse(fixture('atom.xml'), 'https://news.example.com/atom', since);
  assert.equal(oil.title, 'Oil jumps 3%');
  assert.equal(oil.guid, 'tag:example.com,2026:oil');
  assert.equal(oil.bodyText, 'Brent crude rose after supply news.');
});

test('canonical URLs strip tracking, fragments, www and trailing slashes', () => {
  assert.equal(canonicalizeUrl('http://WWW.Example.com/a/b/?utm_source=x&id=2#top'), 'https://example.com/a/b?id=2');
  assert.equal(canonicalizeUrl('https://example.com/a/b'), 'https://example.com/a/b');
});

test('ingest dedupes across feeds and keeps going when a feed fails', async () => {
  const db = testDb();
  const ok = new FakeIngestor([article(1), article(2)]);
  const opts = { since, minBodyChars: 0, maxBodyChars: 8000, fetchPages: false, log: () => {} };
  const feeds = enabledFeeds(db).length;
  // Every seeded feed returns the same two stories: only the first feed's copies are new.
  const first = await ingestFeeds(db, ok, opts);
  assert.equal(first.newArticles, 2);
  assert.equal(first.duplicates, 2 * (feeds - 1));
  // Same story under a different GUID but the same canonical URL is still a duplicate.
  const again = new FakeIngestor([{ ...article(1), guid: 'other' }]);
  assert.equal((await ingestFeeds(db, again, opts)).newArticles, 0);
  const down = new FakeIngestor([]);
  down.fail = true;
  const failed = await ingestFeeds(db, down, opts);
  assert.equal(failed.feedErrors, feeds);
});

test('a fresh database is seeded with the NPR and market-matched feeds', () => {
  const names = enabledFeeds(testDb()).map((f) => f.name);
  assert.equal(names.length, 20);
  for (const n of ['NPR News', 'CNBC Energy', 'CoinDesk', 'EIA Press Releases', 'Deadline', 'Politico']) assert.ok(names.includes(n), n);
});
