// FeedIngestor for RSS 2.0 and Atom feeds. Tolerates missing dates, missing descriptions and
// relative links; a broken item is skipped rather than failing the feed.
import Parser from 'rss-parser';
import type { Article, FeedConfig, FeedIngestor } from './FeedIngestor.ts';
import { canonicalizeUrl } from './dedupe.ts';
import { htmlToText } from './html.ts';

type Item = Parser.Item & { id?: string; 'content:encoded'?: string; summary?: string; [k: string]: unknown };

const USER_AGENT = 'kalshi-bot/0.1 (personal news reader; paper-trading experiment)';

function toIso(item: Item): string | null {
  const s = item.isoDate || item.pubDate;
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

export function parsedItemToArticle(item: Item, feedUrl: string): Article | null {
  const link = typeof item.link === 'string' ? item.link.trim() : '';
  const guidRaw = item.guid ?? item.id;
  const guid = typeof guidRaw === 'string' && guidRaw.trim() ? guidRaw.trim() : null;
  let url = link || (guid && /^https?:\/\//.test(guid) ? guid : '');
  if (!url) return null;
  try {
    url = new URL(url, feedUrl).toString();
  } catch {
    return null;
  }
  const title = htmlToText(String(item.title ?? '')) || '(untitled)';
  const html = String(item['content:encoded'] || item.content || item.summary || item.contentSnippet || '');
  return {
    guid,
    url,
    canonicalUrl: canonicalizeUrl(url),
    title,
    publishedAt: toIso(item),
    bodyText: htmlToText(html),
    raw: item as Record<string, unknown>,
  };
}

export class RssFeedIngestor implements FeedIngestor {
  private readonly parser = new Parser<Record<string, unknown>, Item>({
    customFields: { item: ['content:encoded', 'summary', 'id'] },
  });

  async parse(xml: string, feedUrl: string, since: Date): Promise<Article[]> {
    const feed = await this.parser.parseString(xml);
    const out: Article[] = [];
    for (const item of feed.items ?? []) {
      const a = parsedItemToArticle(item, feedUrl);
      if (!a) continue;
      if (a.publishedAt && Date.parse(a.publishedAt) < since.getTime()) continue;
      out.push(a);
    }
    return out;
  }

  async fetchArticles(feed: FeedConfig, since: Date): Promise<Article[]> {
    const res = await fetch(feed.url, {
      headers: { 'user-agent': USER_AGENT, accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' },
      signal: AbortSignal.timeout(20000),
      redirect: 'follow',
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' fetching ' + feed.url);
    return this.parse(await res.text(), feed.url, since);
  }
}
