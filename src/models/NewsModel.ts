import type { ModelResult } from './types.ts';

export interface ArticleInput {
  id: number;
  title: string;
  source: string;
  publishedAt: string | null;
  body: string;
}

// Exactly three lines.
export interface ArticleSummary {
  lines: [string, string, string];
}

export interface NewsModel {
  readonly provider: string;
  readonly model: string;
  readonly summaryPromptVersion: string;
  summarize(article: ArticleInput): Promise<ModelResult<ArticleSummary>>;
}

export function summaryText(s: ArticleSummary): string {
  return s.lines.map((l) => l.trim()).join('\n');
}
