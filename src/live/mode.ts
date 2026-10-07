// Safety locks for PAPER/LIVE. Startup refuses (throws) rather than silently falling back to
// paper. LIVE needs all of:
//   1. "mode": "LIVE" in config.json
//   2. KALSHI_LIVE_TRADING=enabled in .env
//   3. KALSHI_API_KEY_ID and KALSHI_PRIVATE_KEY_PATH in .env (key file chmod 600)
//   4. a database that is new or already LIVE on the same Kalshi environment
// and trading on production additionally needs KALSHI_PRODUCTION=yes-real-money.
import type { Config } from '../config/config.ts';
import { secrets } from '../config/config.ts';
import type { DB } from '../db/db.ts';
import { getExperiment } from '../paper/bankroll.ts';

export class ModeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModeError';
  }
}

export interface ModeEnv {
  liveTradingEnabled: boolean;
  productionConfirmed: boolean;
  kalshiKeyId: string | undefined;
  kalshiPrivateKeyPath: string | undefined;
}

const fromSecrets = (): ModeEnv => ({
  liveTradingEnabled: secrets.liveTradingEnabled,
  productionConfirmed: secrets.productionConfirmed,
  kalshiKeyId: secrets.kalshiKeyId,
  kalshiPrivateKeyPath: secrets.kalshiPrivateKeyPath,
});

export function assertModeAllowed(cfg: Config, db: DB, env: ModeEnv = fromSecrets()): void {
  const exp = getExperiment(db);
  const runModes = (db.prepare('SELECT DISTINCT mode FROM strategy_runs').all() as { mode: string }[]).map((r) => r.mode);

  if (cfg.mode === 'PAPER') {
    if (exp?.mode === 'LIVE' || runModes.includes('LIVE')) {
      throw new ModeError('This database belongs to a LIVE experiment; PAPER mode needs its own database (set "dbPath" in config.json).');
    }
    return;
  }

  if (!env.liveTradingEnabled) {
    throw new ModeError('config.json says "mode": "LIVE", but .env does not set KALSHI_LIVE_TRADING=enabled. Refusing to start.');
  }
  if (!env.kalshiKeyId || !env.kalshiPrivateKeyPath) {
    throw new ModeError('LIVE mode needs KALSHI_API_KEY_ID and KALSHI_PRIVATE_KEY_PATH in .env.');
  }
  if (cfg.kalshi.environment === 'production' && !env.productionConfirmed) {
    throw new ModeError('"environment": "production" trades real money and also needs KALSHI_PRODUCTION=yes-real-money in .env.');
  }
  if (exp && exp.mode !== 'LIVE') {
    throw new ModeError('This database holds a PAPER experiment; LIVE needs a fresh database (set "dbPath" in config.json, e.g. data/kalshi-live.db).');
  }
  if (runModes.some((m) => m !== 'LIVE')) {
    throw new ModeError('This database has PAPER runs (dry runs count); LIVE needs a fresh database (set "dbPath" in config.json).');
  }
  if (exp && exp.kalshi_environment !== cfg.kalshi.environment) {
    throw new ModeError('This database is a LIVE experiment on Kalshi ' + exp.kalshi_environment + ', but config.json says ' +
      cfg.kalshi.environment + '. Use a separate database for each environment.');
  }
}

export function modeLabel(cfg: Config): string {
  if (cfg.mode === 'PAPER') return 'PAPER';
  return cfg.kalshi.environment === 'production' ? 'LIVE · REAL MONEY' : 'LIVE · DEMO';
}
