// Summarizes recent articles that have no summary yet. Existing summaries are never redone or
// overwritten: an article's first summary is the one the system used.
import type { Config } from '../config/config.ts';
import type { DB } from '../db/db.ts';
import { nowIso } from '../db/db.ts';
import { summaryText, type NewsModel } from '../models/NewsModel.ts';
import { recordModelRun } from '../models/record.ts';
import { ModelCallError } from '../models/types.ts';
import { mapPool } from '../time.ts';
import { recentArticles } from './ingest.ts';

export interface SummaryCounts {
  recent: number;
  alreadySummarized: number;
  summarized: number;
  failed: number;
}

export async function summarizeRecent(
  db: DB,
  model: NewsModel,
  cfg: Config,
  runId: string | null,
  since: Date,
  log: (msg: string) => void,
): Promise<SummaryCounts> {
  const articles = recentArticles(db, since);
  const todo = articles.filter((a) => a.summary_id === null);
  const counts: SummaryCounts = { recent: articles.length, alreadySummarized: articles.length - todo.length, summarized: 0, failed: 0 };
  const insert = db.prepare(`INSERT INTO article_summaries (article_id, summary, provider, model, model_version, prompt_version, model_run_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

  await mapPool(todo, cfg.news.summaryConcurrency, async (a) => {
    try {
      const { value, meta } = await model.summarize({
        id: a.id, title: a.title, source: a.feed_name, publishedAt: a.published_at, body: a.body_text ?? '',
      });
      const runRow = recordModelRun(db, runId, 'summary', meta, null, cfg.models.pricing);
      insert.run(a.id, summaryText(value), meta.provider, meta.model, meta.modelVersion, meta.promptVersion, runRow, nowIso());
      counts.summarized++;
    } catch (err) {
      counts.failed++;
      if (err instanceof ModelCallError) recordModelRun(db, runId, 'summary', err.meta, err.message, cfg.models.pricing);
      log('  summary failed for article ' + a.id + ' (' + a.title.slice(0, 60) + '): ' + String(err instanceof Error ? err.message : err));
    }
  });
  return counts;
}
