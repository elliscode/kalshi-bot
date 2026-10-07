import { DEFAULTS, deepMerge, type Config } from '../src/config/config.ts';
import { openMigratedDb, type DB } from '../src/db/db.ts';
import type { KalshiClient } from '../src/kalshi/KalshiClient.ts';
import { normalizeMarket, normalizeResult } from '../src/kalshi/PublicKalshiClient.ts';
import type { EventInfo, Market, MarketResult, Orderbook, RawMarket, SeriesInfo } from '../src/kalshi/types.ts';
import type { Article, FeedConfig, FeedIngestor } from '../src/news/FeedIngestor.ts';
import type { TradeDecision } from '../src/execution/ExecutionService.ts';

export function testConfig(override: unknown = {}): Config {
  return deepMerge(structuredClone(DEFAULTS), override);
}

export function testDb(): DB {
  return openMigratedDb(':memory:');
}

export function rawMarket(over: Partial<RawMarket> = {}): RawMarket {
  return {
    ticker: 'KXTEST-1',
    event_ticker: 'KXTEST',
    title: 'Will the test thing happen?',
    status: 'active',
    market_type: 'binary',
    close_time: new Date(Date.now() + 6 * 3600000).toISOString(),
    yes_bid_dollars: '0.3000',
    yes_ask_dollars: '0.3200',
    no_bid_dollars: '0.6800',
    no_ask_dollars: '0.7000',
    yes_bid_size_fp: '500.00',
    yes_ask_size_fp: '500.00',
    volume_24h_fp: '1000.00',
    rules_primary: 'Resolves YES if the test thing happens.',
    ...over,
  };
}

export function market(over: Partial<RawMarket> = {}): Market {
  return normalizeMarket(rawMarket(over));
}

export class FakeKalshi implements KalshiClient {
  markets: RawMarket[];
  results = new Map<string, Partial<RawMarket>>();
  events = new Map<string, { category: string; series: string }>();
  series = new Map<string, { fee_type: string; fee_multiplier: number; category: string }>();
  orderbooks = new Map<string, Orderbook>();

  constructor(markets: RawMarket[]) {
    this.markets = markets;
  }

  async listOpenMarketsClosingBetween(): Promise<Market[]> {
    return this.markets.map(normalizeMarket);
  }

  async getEvent(t: string): Promise<EventInfo> {
    const e = this.events.get(t) ?? { category: 'Economics', series: 'SER-' + t };
    return { ticker: t, seriesTicker: e.series, title: 'Event ' + t, subTitle: '', category: e.category, raw: { event_ticker: t, series_ticker: e.series } };
  }

  async getSeries(t: string): Promise<SeriesInfo> {
    const s = this.series.get(t) ?? { fee_type: 'quadratic', fee_multiplier: 1, category: 'Economics' };
    return { ticker: t, title: t, category: s.category, feeType: s.fee_type, feeMultiplier: s.fee_multiplier, raw: { ticker: t } };
  }

  async getMarkets(tickers: string[]): Promise<Market[]> {
    return this.markets.filter((m) => tickers.includes(m.ticker)).map(normalizeMarket);
  }

  async getMarketResults(tickers: string[]): Promise<MarketResult[]> {
    return tickers.map((t) => {
      const base = this.markets.find((m) => m.ticker === t) ?? rawMarket({ ticker: t });
      return normalizeResult({ ...base, ...(this.results.get(t) ?? {}) });
    });
  }

  async getOrderbook(t: string): Promise<Orderbook> {
    const book = this.orderbooks.get(t);
    if (book) return book;
    // Default: mirror the quote with plenty of size.
    const m = normalizeMarket(this.markets.find((x) => x.ticker === t)!);
    return {
      yesBids: m.yesBid ? [{ price: m.yesBid, size: 1000 }] : [],
      noBids: m.yesAsk ? [{ price: 10000 - m.yesAsk, size: 1000 }] : [],
      raw: {},
    };
  }
}

export class FakeIngestor implements FeedIngestor {
  articles: Article[];
  fail = false;

  constructor(articles: Article[]) {
    this.articles = articles;
  }

  async fetchArticles(_feed: FeedConfig): Promise<Article[]> {
    if (this.fail) throw new Error('feed down');
    return this.articles;
  }
}

export function article(n: number): Article {
  return {
    guid: 'guid-' + n,
    url: 'https://example.com/story/' + n,
    canonicalUrl: 'https://example.com/story/' + n,
    title: 'Story ' + n,
    publishedAt: new Date().toISOString(),
    bodyText: 'Body of story ' + n + '. '.repeat(10),
    raw: {},
  };
}

export function decision(over: Partial<TradeDecision> = {}): TradeDecision {
  return {
    runId: 'r1', ticker: 'KXTEST-1', eventTicker: 'KXTEST', exchangeIndex: 0, marketQuestion: 'Q?', closeTime: null, expectedResolutionAt: null,
    direction: 'YES', contracts: 3, contractPrice: 3000, limitPrice: 3000, cost: 9000, estimatedFees: 500, betAmount: 10000,
    marketProbability: 0.31, modelProbability: 0.5, probabilityEdgePts: 19, modelConfidence: 0.7,
    estimatedGrossPayout: 30000, estimatedNetProfit: 20500, expectedValue: 5500, reasoning: 'because',
    newsArticleIds: [], modelProvider: 'fake', modelName: 'fake', promptVersion: 'P1', predictionId: null,
    snapshotId: null, orderbookJson: null, ...over,
  };
}
