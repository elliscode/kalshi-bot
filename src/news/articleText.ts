// Full article text from the article's web page (used when the feed only carries a teaser).
import { Readability } from '@mozilla/readability';
import { JSDOM, VirtualConsole } from 'jsdom';

const USER_AGENT = 'kalshi-bot/0.1 (personal news reader; paper-trading experiment)';

export async function fetchArticleText(url: string, maxChars: number): Promise<string | null> {
  const res = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'text/html' },
    signal: AbortSignal.timeout(10000),
    redirect: 'follow',
  });
  if (!res.ok) return null;
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('html')) return null;
  const html = await res.text();
  const virtualConsole = new VirtualConsole(); // swallow CSS/script parse noise
  const dom = new JSDOM(html, { url, virtualConsole });
  const parsed = new Readability(dom.window.document).parse();
  dom.window.close();
  const text = (parsed?.textContent ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, maxChars) : null;
}
