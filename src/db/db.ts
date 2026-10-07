// SQLite connection plus a tiny migration runner: every migrations/NNN_*.sql file not yet listed
// in schema_migrations is applied in name order, each inside a transaction.
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { ROOT, loadConfig, resolveFromRoot } from '../config/config.ts';

export type DB = Database.Database;

const MIGRATIONS_DIR = path.join(ROOT, 'migrations');

export function openDb(file?: string): DB {
  const target = file ?? resolveFromRoot(loadConfig().dbPath);
  if (target !== ':memory:') fs.mkdirSync(path.dirname(target), { recursive: true });
  const db = new Database(target);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

export function migrate(db: DB, log: (msg: string) => void = () => {}): string[] {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const applied = new Set(
    (db.prepare('SELECT name FROM schema_migrations').all() as { name: string }[]).map((r) => r.name),
  );
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  const ran: string[] = [];
  for (const f of files) {
    if (applied.has(f)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, nowIso());
    })();
    log('applied migration ' + f);
    ran.push(f);
  }
  return ran;
}

// Opens the configured database and brings it up to date.
export function openMigratedDb(file?: string): DB {
  const db = openDb(file);
  migrate(db);
  return db;
}

export function nowIso(d: Date = new Date()): string {
  return d.toISOString();
}
