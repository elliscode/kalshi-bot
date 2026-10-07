-- Feeds matched to the categories of Kalshi markets that close within 24 hours (markets,
-- economy, energy, crypto, entertainment, tech, politics). Each was checked with the app's feed
-- parser on 2026-10-06. INSERT OR IGNORE: databases that already have a feed keep it as is.
INSERT OR IGNORE INTO feeds (url, name, category, enabled, added_at) VALUES
  ('https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114', 'CNBC Top News', 'markets', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258', 'CNBC Economy', 'economy', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10000664', 'CNBC Finance', 'markets', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=19836768', 'CNBC Energy', 'energy', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://feeds.content.dowjones.io/public/rss/mw_topstories', 'MarketWatch', 'markets', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://www.coindesk.com/arc/outboundfeeds/rss/', 'CoinDesk', 'crypto', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://cointelegraph.com/rss', 'Cointelegraph', 'crypto', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://decrypt.co/feed', 'Decrypt', 'crypto', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://oilprice.com/rss/main', 'OilPrice.com', 'energy', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://www.eia.gov/rss/press_rss.xml', 'EIA Press Releases', 'energy', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://www.federalreserve.gov/feeds/press_all.xml', 'Federal Reserve', 'economy', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://www.bls.gov/feed/bls_latest.rss', 'BLS Latest Releases', 'economy', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://deadline.com/feed/', 'Deadline', 'entertainment', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://variety.com/feed/', 'Variety', 'entertainment', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://techcrunch.com/feed/', 'TechCrunch', 'tech', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://www.theverge.com/rss/index.xml', 'The Verge', 'tech', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('https://rss.politico.com/politics-news.xml', 'Politico', 'politics', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
