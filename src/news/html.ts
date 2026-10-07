import { JSDOM } from 'jsdom';

// Plain text from an HTML fragment, with whitespace collapsed.
export function htmlToText(html: string): string {
  if (!html) return '';
  const text = JSDOM.fragment('<div>' + html + '</div>').textContent ?? '';
  return text.replace(/\s+/g, ' ').trim();
}
