-- Example starting feeds. Any RSS/Atom feed works: add more with
--   node src/cli.ts feeds add <url> --name "..." [--category ...]
-- and turn these off with `feeds disable <id>`.
INSERT OR IGNORE INTO feeds (url, name, category, enabled, added_at) VALUES
  ('https://feeds.npr.org/1001/rss.xml', 'NPR News', 'news', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://feeds.npr.org/1006/rss.xml', 'NPR Business', 'business', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://feeds.npr.org/1014/rss.xml', 'NPR Politics', 'politics', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
