// Dashboard server: login page, JSON API (session + CSRF), and the public paper-trade feed.
// Listens on 127.0.0.1 only; Caddy terminates HTTPS for the public hostname.
import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import { analytics } from '../analytics.ts';
import { createAuth, type Auth } from '../auth/auth.ts';
import { ROOT, secrets, type Config } from '../config/config.ts';
import type { DB } from '../db/db.ts';
import { startScheduler } from '../jobs/scheduler.ts';
import type { Runtime } from '../runtime.ts';
import { tradeFeedXml } from '../rss/tradeFeed.ts';
import * as q from './queries.ts';

const PUBLIC_DIR = path.join(ROOT, 'public');

function readPublic(name: string): string {
  return fs.readFileSync(path.join(PUBLIC_DIR, name), 'utf8');
}

export function createApp(db: DB, cfg: Config, auth: Auth): express.Express {
  const app = express();
  app.set('trust proxy', 'loopback'); // client IP from Caddy's X-Forwarded-For, trusted only from 127.0.0.1
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'same-origin');
    next();
  });

  // Logged in: the dashboard (with the session's CSRF token). Otherwise: the login page and, from
  // home, a new code in the server log.
  app.get('/', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const s = auth.session(req);
    if (s) {
      res.type('html').send(readPublic('index.html').replace('<!--CSRF-->', () => '<meta name="csrf" content="' + s.csrf + '">'));
      return;
    }
    const issued = auth.startAttempt(req, res);
    res.type('html').send(readPublic('login.html')
      .replace('<!--NOTICE-->', () => (issued ? '' : 'Login is only available from the home network')));
  });

  app.post('/login', auth.login);

  // Static CSS/JS (no data in them).
  app.use('/css', express.static(path.join(PUBLIC_DIR, 'css'), { index: false }));
  app.use('/js', express.static(path.join(PUBLIC_DIR, 'js'), { index: false }));

  // Paper-trade RSS for friends. Public unless TRADE_FEED_KEY is set.
  app.get('/feed.xml', (req, res) => {
    const key = secrets.tradeFeedKey;
    if (key && req.query.key !== key) {
      res.status(404).send('Not found');
      return;
    }
    res.type('application/rss+xml').send(tradeFeedXml(db, cfg.publicHost));
  });

  // Everything under /api requires a session cookie plus the X-CSRF-Token header.
  const api = express.Router();
  api.use(auth.requireSessionAndCsrf);
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  const json = (fn: (req: Request) => unknown) => (req: Request, res: Response) => {
    try {
      const out = fn(req);
      if (out === null || out === undefined) res.status(404).json({ error: 'not found' });
      else res.json(out);
    } catch (err) {
      console.error('[api] ' + req.path + ':', err);
      res.status(500).json({ error: 'internal error' });
    }
  };
  api.get('/summary', json(() => q.summary(db, cfg)));
  api.get('/bankroll/history', json(() => q.bankrollHistory(db)));
  api.get('/news', json((req) => q.news(db, Math.min(Number(req.query.hours) || cfg.news.lookbackHours, 24 * 31))));
  api.get('/candidates', json((req) => q.candidates(db, typeof req.query.run === 'string' && req.query.run !== 'latest' ? req.query.run : null)));
  api.get('/markets/:ticker', json((req) => q.marketDetail(db, String(req.params.ticker))));
  api.get('/trades', json(() => q.trades(db)));
  api.get('/runs', json(() => q.runs(db, 60)));
  api.get('/runs/:id', json((req) => q.run(db, String(req.params.id))));
  api.get('/analytics', json(() => analytics(db, cfg.timezone)));
  api.get('/ai-cost', json(() => q.aiCost(db)));
  app.use('/api', api);

  return app;
}

export async function startServer(db: DB, cfg: Config, rt: Runtime): Promise<void> {
  const auth = createAuth(db, cfg);
  const app = createApp(db, cfg, auth);
  if (cfg.schedule.enabled) startScheduler(db, cfg, rt);
  else console.log('[scheduler] disabled in config');
  await new Promise<void>((resolve) => {
    app.listen(cfg.port, cfg.host, () => {
      console.log('Listening on http://' + cfg.host + ':' + cfg.port + ' (public: https://' + cfg.publicHost + ') [' + rt.label + ']');
      resolve();
    });
  });
}
