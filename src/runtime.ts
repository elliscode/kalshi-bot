// Builds everything that depends on PAPER vs LIVE, after the mode safety checks pass. The CLI and
// the scheduler both go through here, so there is one place that decides how trades execute.
import type { Config } from './config/config.ts';
import { kalshiBaseUrl, secrets } from './config/config.ts';
import type { DB } from './db/db.ts';
import type { ExecutionService } from './execution/ExecutionService.ts';
import { LiveExecutionService } from './execution/LiveExecutionService.ts';
import { PaperExecutionService } from './execution/PaperExecutionService.ts';
import { loadSigner } from './kalshi/auth.ts';
import { PublicKalshiClient } from './kalshi/PublicKalshiClient.ts';
import { AuthenticatedKalshiClient, type KalshiTradingClient } from './kalshi/TradingClient.ts';
import { assertModeAllowed, modeLabel } from './live/mode.ts';

export interface Runtime {
  mode: 'PAPER' | 'LIVE';
  label: string;
  kalshi: PublicKalshiClient;
  trading: KalshiTradingClient | null;
  executor: ExecutionService;
}

export function createRuntime(db: DB, cfg: Config): Runtime {
  assertModeAllowed(cfg, db);
  const kalshi = new PublicKalshiClient(kalshiBaseUrl(cfg), cfg.kalshi.minIntervalMs);
  if (cfg.mode === 'PAPER') {
    return { mode: 'PAPER', label: modeLabel(cfg), kalshi, trading: null, executor: new PaperExecutionService(db) };
  }
  const trading = tradingClient(cfg);
  return { mode: 'LIVE', label: modeLabel(cfg), kalshi, trading, executor: new LiveExecutionService(db, trading) };
}

// Authenticated client for the configured Kalshi environment, from the key in .env. Used by LIVE,
// and by `live check` (read-only) in any mode.
export function tradingClient(cfg: Config): KalshiTradingClient {
  const keyId = secrets.kalshiKeyId;
  const keyPath = secrets.kalshiPrivateKeyPath;
  if (!keyId || !keyPath) throw new Error('Set KALSHI_API_KEY_ID and KALSHI_PRIVATE_KEY_PATH in .env');
  const env = cfg.kalshi.environment;
  const base = env === 'demo' ? cfg.kalshi.demoBaseUrl : cfg.kalshi.baseUrl;
  return new AuthenticatedKalshiClient(base, env, loadSigner(keyId, keyPath), cfg.kalshi.minIntervalMs);
}
