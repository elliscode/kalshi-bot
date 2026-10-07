// Authenticated Kalshi portfolio and order API (LIVE mode only). Field names follow Kalshi's
// docs (docs.kalshi.com): V2 orders use a single YES book, so buying YES is side "bid" and taking
// a NO position is side "ask", with prices always given as the YES price.
import { parseDollars, parseFp, TICKS_PER_CENT, TICKS_PER_DOLLAR } from '../money.ts';
import { sleep } from '../time.ts';
import { authHeaders, type Signer } from './auth.ts';
import { Throttle } from './throttle.ts';

export interface OrderRequest {
  ticker: string;
  side: 'bid' | 'ask'; // bid = buy YES, ask = NO exposure
  count: number; // whole contracts
  yesPrice: number; // ticks: worst YES price (bid) / lowest YES price (ask) accepted
  clientOrderId: string;
}

export interface OrderResult {
  orderId: string;
  fillCount: number;
  remainingCount: number;
  averageFillPrice: number | null; // ticks
  averageFeePaid: number | null; // ticks per contract
  raw: unknown;
}

export interface Fill {
  fillId: string;
  orderId: string;
  ticker: string;
  outcomeSide: 'yes' | 'no';
  count: number;
  yesPrice: number; // ticks
  noPrice: number; // ticks
  fee: number; // ticks
  createdTime: string;
}

export interface Position {
  ticker: string;
  position: number; // contracts: positive = YES, negative = NO
  exposure: number; // ticks
}

export interface Settlement {
  ticker: string;
  marketResult: string; // yes | no | scalar
  revenue: number; // ticks paid out
  fee: number; // ticks
  value: number | null; // ticks per YES contract
  settledTime: string;
}

export interface KalshiTradingClient {
  readonly environment: 'demo' | 'production';
  getBalance(): Promise<number>; // ticks, all shards
  // Cash per Kalshi shard (exchange_index -> ticks). An order can only use its market's shard.
  getShardBalances(): Promise<Map<number, number>>;
  createOrder(order: OrderRequest): Promise<OrderResult>;
  getFills(q: { orderId?: string; ticker?: string; minTs?: Date }): Promise<Fill[]>;
  getPositions(): Promise<Position[]>;
  getSettlements(q: { ticker?: string; minTs?: Date }): Promise<Settlement[]>;
}

// Kalshi answered and refused the order: it definitely was not placed.
export class OrderRejectedError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'OrderRejectedError';
    this.status = status;
  }
}

// No clear answer (network error, timeout, 5xx): the order may or may not exist.
export class OrderOutcomeUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderOutcomeUnknownError';
  }
}

const MAX_GET_RETRIES = 4;

const centsToTicks = (c: unknown) => (typeof c === 'number' ? c * TICKS_PER_CENT : 0);

export function priceString(ticks: number): string {
  return (ticks / TICKS_PER_DOLLAR).toFixed(4);
}

export class AuthenticatedKalshiClient implements KalshiTradingClient {
  readonly environment: 'demo' | 'production';
  private readonly baseUrl: string;
  private readonly signer: Signer;
  private readonly throttle: Throttle;

  constructor(baseUrl: string, environment: 'demo' | 'production', signer: Signer, minIntervalMs: number) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.environment = environment;
    this.signer = signer;
    this.throttle = new Throttle(minIntervalMs);
  }

  private async send(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
    await this.throttle.wait();
    const url = this.baseUrl + path;
    return fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...authHeaders(this.signer, method, url),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
  }

  // GETs are safe to retry.
  private async get<T>(path: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.send('GET', path);
      } catch (err) {
        if (attempt >= MAX_GET_RETRIES) throw new Error('Kalshi GET ' + path + ' failed: ' + String(err));
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (res.ok) return (await res.json()) as T;
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_GET_RETRIES) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new Error('Kalshi ' + res.status + ' for GET ' + path + ': ' + (await res.text()).slice(0, 300));
    }
  }

  private async getAllPages<T>(path: string, params: URLSearchParams, key: string): Promise<T[]> {
    const out: T[] = [];
    let cursor = '';
    do {
      const q = new URLSearchParams(params);
      q.set('limit', '1000');
      if (cursor) q.set('cursor', cursor);
      const page = await this.get<Record<string, unknown>>(path + '?' + q);
      out.push(...((page[key] as T[] | undefined) ?? []));
      cursor = (page.cursor as string | undefined) ?? '';
    } while (cursor);
    return out;
  }

  async getBalance(): Promise<number> {
    const r = await this.get<{ balance: number }>('/portfolio/balance');
    return centsToTicks(r.balance);
  }

  async getShardBalances(): Promise<Map<number, number>> {
    const r = await this.get<{ balance: number; balance_breakdown?: { balance: string; exchange_index: number }[] }>('/portfolio/balance');
    // No breakdown means an unsharded account: everything is on the default shard 0.
    if (!r.balance_breakdown?.length) return new Map([[0, centsToTicks(r.balance)]]);
    return new Map(r.balance_breakdown.map((b) => [b.exchange_index, parseDollars(b.balance) ?? 0]));
  }

  // Never retried: a retry could place a second order.
  async createOrder(o: OrderRequest): Promise<OrderResult> {
    const body = {
      ticker: o.ticker,
      side: o.side,
      count: o.count.toFixed(2),
      price: priceString(o.yesPrice),
      time_in_force: 'immediate_or_cancel',
      self_trade_prevention_type: 'taker_at_cross',
      client_order_id: o.clientOrderId,
    };
    let res: Response;
    try {
      res = await this.send('POST', '/portfolio/events/orders', body);
    } catch (err) {
      throw new OrderOutcomeUnknownError('order request failed: ' + String(err));
    }
    const text = await res.text();
    if (res.status >= 500) throw new OrderOutcomeUnknownError('Kalshi ' + res.status + ': ' + text.slice(0, 300));
    if (!res.ok) throw new OrderRejectedError(res.status, 'Kalshi ' + res.status + ': ' + text.slice(0, 300));
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new OrderOutcomeUnknownError('unreadable order response: ' + text.slice(0, 300));
    }
    const order = (raw.order ?? raw) as Record<string, unknown>;
    return {
      orderId: String(order.order_id ?? ''),
      fillCount: parseFp(order.fill_count as string),
      remainingCount: parseFp(order.remaining_count as string),
      averageFillPrice: parseDollars(order.average_fill_price as string),
      averageFeePaid: parseDollars(order.average_fee_paid as string),
      raw,
    };
  }

  async getFills(q: { orderId?: string; ticker?: string; minTs?: Date }): Promise<Fill[]> {
    const params = new URLSearchParams();
    if (q.orderId) params.set('order_id', q.orderId);
    if (q.ticker) params.set('ticker', q.ticker);
    if (q.minTs) params.set('min_ts', String(Math.floor(q.minTs.getTime() / 1000)));
    const rows = await this.getAllPages<Record<string, unknown>>('/portfolio/fills', params, 'fills');
    return rows.map((f) => ({
      fillId: String(f.fill_id ?? f.trade_id ?? ''),
      orderId: String(f.order_id ?? ''),
      ticker: String(f.ticker ?? ''),
      outcomeSide: (f.outcome_side ?? f.side) === 'no' ? 'no' : 'yes',
      count: parseFp(f.count_fp as string),
      yesPrice: parseDollars(f.yes_price_dollars as string) ?? 0,
      noPrice: parseDollars(f.no_price_dollars as string) ?? 0,
      fee: parseDollars(f.fee_cost as string) ?? 0,
      createdTime: String(f.created_time ?? ''),
    }));
  }

  async getPositions(): Promise<Position[]> {
    const rows = await this.getAllPages<Record<string, unknown>>('/portfolio/positions', new URLSearchParams(), 'market_positions');
    return rows
      .map((p) => ({
        ticker: String(p.ticker ?? ''),
        position: parseFp(p.position_fp as string),
        exposure: parseDollars(p.market_exposure_dollars as string) ?? 0,
      }))
      .filter((p) => p.position !== 0);
  }

  async getSettlements(q: { ticker?: string; minTs?: Date }): Promise<Settlement[]> {
    const params = new URLSearchParams();
    if (q.ticker) params.set('ticker', q.ticker);
    if (q.minTs) params.set('min_ts', String(Math.floor(q.minTs.getTime() / 1000)));
    const rows = await this.getAllPages<Record<string, unknown>>('/portfolio/settlements', params, 'settlements');
    return rows.map((s) => ({
      ticker: String(s.ticker ?? ''),
      marketResult: String(s.market_result ?? ''),
      revenue: centsToTicks(s.revenue),
      fee: parseDollars(s.fee_cost as string) ?? 0,
      value: typeof s.value === 'number' ? s.value * TICKS_PER_CENT : null,
      settledTime: String(s.settled_time ?? ''),
    }));
  }
}
