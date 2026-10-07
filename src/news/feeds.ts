// The configurable feed list (stored in the database, managed from the CLI).
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import type { FeedConfig } from './FeedIngestor.ts';

export interface FeedRow extends FeedConfig {
  enabled: number;
  added_at: string;
  last_fetched_at: string | null;
  last_error: string | null;
}

export function listFeeds(db: DB): FeedRow[] {
  return db.prepare('SELECT * FROM feeds ORDER BY id').all() as FeedRow[];
}

export function enabledFeeds(db: DB): FeedRow[] {
  return db.prepare('SELECT * FROM feeds WHERE enabled = 1 ORDER BY id').all() as FeedRow[];
}

export function addFeed(db: DB, url: string, name: string, category: string | null): number {
  new URL(url); // throws on a malformed URL
  const r = db
    .prepare('INSERT INTO feeds (url, name, category, enabled, added_at) VALUES (?, ?, ?, 1, ?)')
    .run(url, name, category, nowIso());
  return Number(r.lastInsertRowid);
}

export function setFeedEnabled(db: DB, idOrUrl: string, enabled: boolean): number {
  const r = db
    .prepare('UPDATE feeds SET enabled = ? WHERE id = ? OR url = ?')
    .run(enabled ? 1 : 0, Number(idOrUrl) || -1, idOrUrl);
  return r.changes;
}
