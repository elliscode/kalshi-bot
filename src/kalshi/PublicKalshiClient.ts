// KalshiClient over Kalshi's public (unauthenticated) market-data API. Requests are spaced at
// least minIntervalMs apart, and 429/5xx responses are retried with backoff.
import { parseDollars, parseFp } from '../money.ts';
import { sleep } from '../time.ts';
import type { KalshiClient } from './KalshiClient.ts';
import type {
  EventInfo, Level, Market, MarketResult, Orderbook, RawEvent, RawMarket, RawSeries, SeriesInfo,
} from './types.ts';

const MAX_RETRIES = 5;
const TICKERS_PER_REQUEST = 100;
const SETTLED_STATUSES = new Set(['settled', 'finalized']);

export function normalizeMarket(m: RawMarket): Market {
  return {
    ticker: m.ticker,
    eventTicker: m.event_ticker,
    title: m.title ?? '',
    yesSubTitle: m.yes_sub_title ?? '',
    status: m.status,
    marketType: m.market_type ?? 'binary',
    closeTime: m.close_time || null,
    expectedExpirationTime: m.expected_expiration_time || null,
    rulesPrimary: m.rules_primary ?? '',
    rulesSecondary: m.rules_secondary ?? '',
    yesBid: parseDollars(m.yes_bid_dollars),
    yesAsk: parseDollars(m.yes_ask_dollars),
    noBid: parseDollars(m.no_bid_dollars),
    noAsk: parseDollars(m.no_ask_dollars),
    yesBidSize: parseFp(m.yes_bid_size_fp),
    yesAskSize: parseFp(m.yes_ask_size_fp),
    lastPrice: parseDollars(m.last_price_dollars),
    volume: parseFp(m.volume_fp),
    volume24h: parseFp(m.volume_24h_fp),
    openInterest: parseFp(m.open_interest_fp),
    raw: m,
  };
}

export function normalizeResult(m: RawMarket): MarketResult {
  const settled = SETTLED_STATUSES.has(m.status);
  return {
    ticker: m.ticker,
    status: m.status,
    result: settled ? (m.result ?? '') : '',
    settlementValue: settled ? parseDollars(m.settlement_value_dollars) : null,
    settledAt: settled ? (m.settlement_ts || null) : null,
    raw: m,
  };
}

function levels(raw: unknown): Level[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((l) => ({ price: parseDollars(l[0]) ?? 0, size: parseFp(l[1]) }))
    .filter((l) => l.price > 0 && l.size > 0)
    .sort((a, b) => b.price - a.price);
}

export class PublicKalshiClient implements KalshiClient {
  private readonly baseUrl: string;
  private readonly minIntervalMs: number;
  private nextSlot = 0;

  constructor(baseUrl: string, minIntervalMs: number) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.minIntervalMs = minIntervalMs;
  }

  private async throttle(): Promise<void> {
    const now = Date.now();
    const wait = this.nextSlot - now;
    this.nextSlot = Math.max(now, this.nextSlot) + this.minIntervalMs;
    if (wait > 0) await sleep(wait);
  }

  private async get<T>(pathAndQuery: string): Promise<T> {
    const url = this.baseUrl + pathAndQuery;
    for (let attempt = 0; ; attempt++) {
      await this.throttle();
      let res: Response;
      try {
        res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      } catch (err) {
        if (attempt >= MAX_RETRIES) throw new Error('Kalshi request failed: ' + url + ': ' + String(err));
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (res.ok) return (await res.json()) as T;
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      throw new Error('Kalshi ' + res.status + ' for ' + url + ': ' + (await res.text()).slice(0, 300));
    }
  }

  async listOpenMarketsClosingBetween(minClose: Date, maxClose: Date): Promise<Market[]> {
    const out: Market[] = [];
    let cursor = '';
    do {
      const q = new URLSearchParams({
        status: 'open',
        limit: '1000',
        min_close_ts: String(Math.floor(minClose.getTime() / 1000)),
        max_close_ts: String(Math.floor(maxClose.getTime() / 1000)),
        mve_filter: 'exclude',
      });
      if (cursor) q.set('cursor', cursor);
      const page = await this.get<{ markets: RawMarket[]; cursor?: string }>('/markets?' + q);
      out.push(...page.markets.map(normalizeMarket));
      cursor = page.cursor ?? '';
    } while (cursor);
    return out;
  }

  async getEvent(eventTicker: string): Promise<EventInfo> {
    const { event } = await this.get<{ event: RawEvent }>('/events/' + encodeURIComponent(eventTicker));
    return {
      ticker: event.event_ticker,
      seriesTicker: event.series_ticker,
      title: event.title ?? '',
      subTitle: event.sub_title ?? '',
      category: event.category ?? '',
      raw: event,
    };
  }

  async getSeries(seriesTicker: string): Promise<SeriesInfo> {
    const { series } = await this.get<{ series: RawSeries }>('/series/' + encodeURIComponent(seriesTicker));
    return {
      ticker: series.ticker,
      title: series.title ?? '',
      category: series.category ?? '',
      feeType: series.fee_type ?? '',
      feeMultiplier: typeof series.fee_multiplier === 'number' ? series.fee_multiplier : NaN,
      raw: series,
    };
  }

  private async rawMarkets(tickers: string[]): Promise<RawMarket[]> {
    const out: RawMarket[] = [];
    for (let i = 0; i < tickers.length; i += TICKERS_PER_REQUEST) {
      const chunk = tickers.slice(i, i + TICKERS_PER_REQUEST);
      const q = new URLSearchParams({ tickers: chunk.join(','), limit: '1000' });
      const page = await this.get<{ markets: RawMarket[] }>('/markets?' + q);
      out.push(...page.markets);
    }
    return out;
  }

  async getMarkets(tickers: string[]): Promise<Market[]> {
    return (await this.rawMarkets(tickers)).map(normalizeMarket);
  }

  async getMarketResults(tickers: string[]): Promise<MarketResult[]> {
    return (await this.rawMarkets(tickers)).map(normalizeResult);
  }

  async getOrderbook(ticker: string): Promise<Orderbook> {
    const raw = await this.get<{ orderbook_fp?: { yes_dollars?: unknown; no_dollars?: unknown } }>(
      '/markets/' + encodeURIComponent(ticker) + '/orderbook',
    );
    return {
      yesBids: levels(raw.orderbook_fp?.yes_dollars),
      noBids: levels(raw.orderbook_fp?.no_dollars),
      raw,
    };
  }
}
