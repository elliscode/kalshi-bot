// Login gate, ported from android-on-kaios/server/auth.js (same pattern as android.elliscode.com).
//
// - Opening the site without a session shows the login page. For requests from the home network, a
//   fresh 8-digit code is generated per page load and printed in the server log.
// - Codes can only be used (and are only generated) from home: private LAN addresses, or the home's
//   own public IP (whatever publicHost resolves to, since its A record points home).
// - At most loginMaxAttempts code submissions per loginWindowMinutes (default 2 per hour), total.
// - Success sets a 128-char session cookie and issues a 128-char CSRF token, both valid for
//   sessionMonths. API requests must carry both.
// - Sessions are stored hashed in SQLite. Log everyone out: node src/cli.ts auth revoke-all
import crypto from 'node:crypto';
import dns from 'node:dns';
import type { NextFunction, Request, Response } from 'express';
import type { Config } from '../config/config.ts';
import type { DB } from '../db/db.ts';

const TOKEN_LENGTH = 128;
const CODE_TTL_MS = 5 * 60 * 1000;
const HOME_IP_REFRESH_MS = 5 * 60 * 1000;
const MAX_PENDING_ATTEMPTS = 100;
const SESSION_COOKIE = 'kalshi_session';
const ATTEMPT_COOKIE = 'kalshi_attempt';
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

// Uniform random [a-zA-Z0-9] string. Bytes >= 248 (the largest multiple of 62 below 256) are
// discarded so every character is equally likely.
export function randomToken(length: number): string {
  let out = '';
  while (out.length < length) {
    for (const b of crypto.randomBytes(length * 2)) {
      if (b < 248) out += ALPHABET[b % 62];
      if (out.length === length) break;
    }
  }
  return out;
}

function newCode(): string {
  return String(crypto.randomInt(0, 100000000)).padStart(8, '0');
}

function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function normalizeIp(ip: string | undefined): string {
  return String(ip || '').replace(/^::ffff:/, '');
}

export function isPrivateIp(rawIp: string): boolean {
  const ip = normalizeIp(rawIp);
  const v4 = ip.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  const v6 = ip.toLowerCase();
  return v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
}

function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function setCookie(res: Response, name: string, value: string, maxAgeSeconds: number): void {
  res.append('Set-Cookie', name + '=' + value + '; Path=/; Max-Age=' + maxAgeSeconds + '; Secure; HttpOnly; SameSite=Strict');
}

interface SessionRow {
  token_hash: string;
  csrf: string;
  created_at_ms: number;
  expires_at_ms: number;
  ip: string | null;
}

export interface Auth {
  startAttempt(req: Request, res: Response): boolean;
  login(req: Request, res: Response): void;
  session(req: Request): SessionRow | null;
  requireSessionAndCsrf(req: Request, res: Response, next: NextFunction): void;
  stop(): void;
}

export function createAuth(db: DB, cfg: Config): Auth {
  const windowMs = cfg.auth.loginWindowMinutes * 60 * 1000;
  let homeIp: string | null = null;

  function refreshHomeIp(): void {
    dns.promises.resolve4(cfg.publicHost).then((ips) => {
      if (ips[0] !== homeIp) console.log('[login] home public IP (' + cfg.publicHost + '): ' + ips[0]);
      homeIp = ips[0];
    }).catch(() => { /* not resolvable (yet): only LAN addresses count as home */ });
  }
  refreshHomeIp();
  const homeTimer = setInterval(refreshHomeIp, HOME_IP_REFRESH_MS);
  homeTimer.unref();

  const isHome = (ip: string) => (homeIp !== null && normalizeIp(ip) === homeIp) || isPrivateIp(ip);

  const attempts = new Map<string, { code: string; ip: string; createdAt: number }>();
  let submissions: number[] = [];

  const pruneTimer = setInterval(() => {
    db.prepare('DELETE FROM sessions WHERE expires_at_ms <= ?').run(Date.now());
  }, 60 * 60 * 1000);
  pruneTimer.unref();

  function startAttempt(req: Request, res: Response): boolean {
    const ip = normalizeIp(req.ip);
    const previous = parseCookies(req)[ATTEMPT_COOKIE];
    if (previous) attempts.delete(previous); // each reload replaces the previous code
    if (!isHome(ip)) {
      console.log('[login] refused code request from ' + ip + ' (not home)');
      return false;
    }
    if (attempts.size >= MAX_PENDING_ATTEMPTS) attempts.delete(attempts.keys().next().value!);
    const id = randomToken(32);
    const code = newCode();
    attempts.set(id, { code, ip, createdAt: Date.now() });
    setCookie(res, ATTEMPT_COOKIE, id, CODE_TTL_MS / 1000);
    console.log('[login] code ' + code + ' for ' + ip + ' (home)');
    return true;
  }

  // POST /login {code}
  function login(req: Request, res: Response): void {
    const ip = normalizeIp(req.ip);
    if (!isHome(ip)) {
      console.log('[login] refused attempt from ' + ip + ' (not home)');
      res.status(403).json({ error: 'Login is only available from the home network' });
      return;
    }
    const id = parseCookies(req)[ATTEMPT_COOKIE];
    const attempt = id ? attempts.get(id) : undefined;
    if (!attempt || Date.now() - attempt.createdAt > CODE_TTL_MS) {
      if (id) attempts.delete(id);
      res.status(400).json({ error: 'Code expired. Reload for a new one' });
      return;
    }
    const now = Date.now();
    submissions = submissions.filter((t) => now - t < windowMs);
    if (submissions.length >= cfg.auth.loginMaxAttempts) {
      const minutes = Math.ceil((submissions[0] + windowMs - now) / 60000);
      console.log('[login] rate limited attempt from ' + ip);
      res.status(429).json({ error: 'Too many attempts. Try again in ' + minutes + ' min' });
      return;
    }
    submissions.push(now);
    attempts.delete(id!); // one guess per code
    const code = req.body && typeof req.body.code === 'string' ? req.body.code : '';
    if (!safeEqual(code, attempt.code)) {
      console.log('[login] wrong code from ' + ip);
      res.status(401).json({ error: 'Wrong code. Reload for a new one' });
      return;
    }
    const token = randomToken(TOKEN_LENGTH);
    const expires = new Date();
    expires.setMonth(expires.getMonth() + cfg.auth.sessionMonths);
    db.prepare('INSERT INTO sessions (token_hash, csrf, created_at_ms, expires_at_ms, ip) VALUES (?, ?, ?, ?, ?)')
      .run(sha256(token), randomToken(TOKEN_LENGTH), now, expires.getTime(), ip);
    setCookie(res, SESSION_COOKIE, token, Math.floor((expires.getTime() - now) / 1000));
    setCookie(res, ATTEMPT_COOKIE, '', 0);
    console.log('[login] session created for ' + ip + ', expires ' + expires.toISOString());
    res.json({ ok: true });
  }

  // The session for this request's cookie, or null.
  function session(req: Request): SessionRow | null {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (!token || token.length !== TOKEN_LENGTH) return null;
    const s = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(sha256(token)) as SessionRow | undefined;
    return s && s.expires_at_ms > Date.now() ? s : null;
  }

  // For API routes: session cookie plus a matching X-CSRF-Token header.
  function requireSessionAndCsrf(req: Request, res: Response, next: NextFunction): void {
    const s = session(req);
    if (s && safeEqual(req.get('X-CSRF-Token') || '', s.csrf)) return next();
    console.log('[auth] rejected ' + req.method + ' ' + req.path + ' from ' + normalizeIp(req.ip) +
      (s ? ' (bad CSRF token)' : ' (no valid session)'));
    res.status(401).json({ error: 'login required' });
  }

  return {
    startAttempt, login, session, requireSessionAndCsrf,
    stop: () => {
      clearInterval(homeTimer);
      clearInterval(pruneTimer);
    },
  };
}
