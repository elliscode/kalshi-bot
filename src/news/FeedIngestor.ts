// Fetching and parsing a feed is isolated here so feed-specific quirks stay out of the pipeline.
export interface FeedConfig {
  id: number;
  url: string;
  name: string;
  category: string | null;
}

export interface Article {
  guid: string | null;
  url: string;
  canonicalUrl: string;
  title: string;
  publishedAt: string | null; // ISO UTC
  bodyText: string;
  raw: Record<string, unknown>;
}

export interface FeedIngestor {
  // Items published at or after `since` (items without a date are included).
  fetchArticles(feed: FeedConfig, since: Date): Promise<Article[]>;
}
