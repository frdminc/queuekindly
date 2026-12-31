// @ts-check
// Local zero-dependency SQLite store backed by Node's built-in node:sqlite.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { applySchema } from './schema.mjs';

/**
 * @typedef {Object} SqlStore
 * @property {'node-sqlite' | 'cloudflare-do'} kind
 * @property {(sql: string) => void} exec
 * @property {(sql: string, params?: any[]) => any} get
 * @property {(sql: string, params?: any[]) => any[]} all
 * @property {(sql: string, params?: any[]) => { changes: number }} run
 * @property {<T>(fn: () => T) => T} transaction
 * @property {() => void} close
 * @property {(destPath: string) => void} [backupToFile]
 */

/**
 * Open a local SQLite database file (or ':memory:') with WAL, foreign keys, and schema applied.
 * @param {string} dbPath
 * @returns {SqlStore}
 */
export function openSqliteStore(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = FULL');
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {
      // Best-effort permission tightening on non-POSIX filesystems.
    }
  }
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');

  let txDepth = 0;

  /** @type {SqlStore} */
  const store = {
    kind: 'node-sqlite',
    exec(sql) {
      db.exec(sql);
    },
    get(sql, params = []) {
      const row = db.prepare(sql).get(...params);
      return row ? { ...row } : undefined;
    },
    all(sql, params = []) {
      return db.prepare(sql).all(...params).map((row) => ({ ...row }));
    },
    run(sql, params = []) {
      const res = db.prepare(sql).run(...params);
      return { changes: Number(res.changes ?? 0) };
    },
    transaction(fn) {
      const depth = txDepth++;
      const sp = `qk_sp_${depth}`;
      if (depth === 0) {
        db.exec('BEGIN IMMEDIATE');
      } else {
        db.exec(`SAVEPOINT ${sp}`);
      }
      try {
        const result = fn();
        if (depth === 0) {
          db.exec('COMMIT');
        } else {
          db.exec(`RELEASE SAVEPOINT ${sp}`);
        }
        return result;
      } catch (err) {
        try {
          if (depth === 0) {
            db.exec('ROLLBACK');
          } else {
            db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
            db.exec(`RELEASE SAVEPOINT ${sp}`);
          }
        } catch {
          // Preserve original error.
        }
        throw err;
      } finally {
        txDepth--;
      }
    },
    backupToFile(destPath) {
      const absDest = path.resolve(destPath);
      fs.mkdirSync(path.dirname(absDest), { recursive: true, mode: 0o700 });
      const tmp = `${absDest}.${randomUUID()}.tmp`;
      const escaped = tmp.replaceAll("'", "''");
      try {
        db.exec(`VACUUM INTO '${escaped}'`);
        fs.chmodSync(tmp, 0o600);
        fs.renameSync(tmp, absDest);
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
    },
    close() {
      db.close();
    },
  };

  applySchema(store);
  return store;
}
