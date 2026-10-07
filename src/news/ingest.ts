// Ingests every enabled feed into `articles`. A failing feed is logged and skipped. Articles are
// deduplicated (within the run and against the database) by GUID and by canonical URL.
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import { fetchArticleText } from './articleText.ts';
import type { Article, FeedIngestor } from './FeedIngestor.ts';
import { enabledFeeds } from './feeds.ts';

export interface IngestOptions {
  since: Date;
  minBodyChars: number;
  maxBodyChars: number;
  fetchPages: boolean;
  log: (msg: string) => void;
}

// After this many failed page fetches from one site in a run, stop trying that site (some news
// sites block automated requests; the feed text is used instead).
const MAX_PAGE_FAILURES_PER_HOST = 2;

export interface IngestCounts {
  feeds: number;
  feedErrors: number;
  itemsSeen: number;
  newArticles: number;
  duplicates: number;
  pageFetches: number;
}

export async function ingestFeeds(db: DB, ingestor: FeedIngestor, opts: IngestOptions): Promise<IngestCounts> {
  const counts: IngestCounts = { feeds: 0, feedErrors: 0, itemsSeen: 0, newArticles: 0, duplicates: 0, pageFetches: 0 };
  const byGuid = db.prepare('SELECT id FROM articles WHERE guid = ? LIMIT 1');
  const byUrl = db.prepare('SELECT id FROM articles WHERE canonical_url = ? LIMIT 1');
  const insert = db.prepare(`INSERT INTO articles
    (feed_id, guid, url, canonical_url, title, published_at, ingested_at, body_text, body_source, raw_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const markFeed = db.prepare('UPDATE feeds SET last_fetched_at = ?, last_error = ? WHERE id = ?');
  const hostFailures = new Map<string, number>();

  for (const feed of enabledFeeds(db)) {
    counts.feeds++;
    let items: Article[];
    try {
      items = await ingestor.fetchArticles(feed, opts.since);
      markFeed.run(nowIso(), null, feed.id);
    } catch (err) {
      counts.feedErrors++;
      markFeed.run(nowIso(), String(err).slice(0, 500), feed.id);
      opts.log('  feed failed: ' + feed.name + ' (' + feed.url + '): ' + String(err));
      continue;
    }
    let added = 0;
    for (const a of items) {
      counts.itemsSeen++;
      if ((a.guid && byGuid.get(a.guid)) || byUrl.get(a.canonicalUrl)) {
        counts.duplicates++;
        continue;
      }
      let body = a.bodyText.slice(0, opts.maxBodyChars);
      let source = 'feed';
      const host = new URL(a.url).hostname;
      if (opts.fetchPages && body.length < opts.minBodyChars && (hostFailures.get(host) ?? 0) < MAX_PAGE_FAILURES_PER_HOST) {
        counts.pageFetches++;
        let page: string | null = null;
        try {
          page = await fetchArticleText(a.url, opts.maxBodyChars);
        } catch (err) {
          opts.log('  page fetch failed (using feed text): ' + a.url + ': ' + String(err));
        }
        if (page && page.length > body.length) {
          body = page;
          source = 'page';
        } else if (!page) {
          const n = (hostFailures.get(host) ?? 0) + 1;
          hostFailures.set(host, n);
          if (n === MAX_PAGE_FAILURES_PER_HOST) opts.log('  ' + host + ' is not serving article pages; using feed text for the rest of this run');
        }
      }
      insert.run(feed.id, a.guid, a.url, a.canonicalUrl, a.title, a.publishedAt, nowIso(), body, source, JSON.stringify(a.raw));
      counts.newArticles++;
      added++;
    }
    opts.log('  ' + feed.name + ': ' + items.length + ' items, ' + added + ' new');
  }
  return counts;
}

export interface ArticleWithSummary {
  id: number;
  title: string;
  url: string;
  published_at: string | null;
  ingested_at: string;
  feed_name: string;
  feed_category: string | null;
  body_text: string | null;
  summary_id: number | null;
  summary: string | null;
  provider: string | null;
  model: string | null;
  prompt_version: string | null;
}

// Articles from the lookback window (by publish time, or ingest time when undated), each with its
// first summary if one exists. Newest first.
export function recentArticles(db: DB, since: Date): ArticleWithSummary[] {
  return db.prepare(`
    SELECT a.id, a.title, a.url, a.published_at, a.ingested_at, a.body_text,
           f.name AS feed_name, f.category AS feed_category,
           s.id AS summary_id, s.summary, s.provider, s.model, s.prompt_version
    FROM articles a
    JOIN feeds f ON f.id = a.feed_id
    LEFT JOIN article_summaries s ON s.id = (
      SELECT MIN(id) FROM article_summaries WHERE article_id = a.id)
    WHERE COALESCE(a.published_at, a.ingested_at) >= ?
    ORDER BY COALESCE(a.published_at, a.ingested_at) DESC`).all(since.toISOString()) as ArticleWithSummary[];
}
