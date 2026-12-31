// @ts-check
// Cloudflare Durable Objects SQLite adapter implementing the shared SqlStore contract.
import { applySchema } from './schema.mjs';

/**
 * Wrap a Cloudflare Durable Object's ctx.storage.sql and ctx.storage.transactionSync.
 * @param {{ exec(sql: string, ...params: any[]): { toArray(): any[], rowsWritten?: number } }} sqlStorage
 * @param {{ transactionSync<T>(fn: () => T): T }} storage
 * @returns {import('./store-sqlite.mjs').SqlStore}
 */
export function createDoStore(sqlStorage, storage) {
  let txDepth = 0;

  /** @type {import('./store-sqlite.mjs').SqlStore} */
  const store = {
    kind: 'cloudflare-do',
    exec(sql) {
      sqlStorage.exec(sql);
    },
    get(sql, params = []) {
      const rows = sqlStorage.exec(sql, ...params).toArray();
      return rows.length > 0 ? { ...rows[0] } : undefined;
    },
    all(sql, params = []) {
      return sqlStorage.exec(sql, ...params).toArray().map((row) => ({ ...row }));
    },
    run(sql, params = []) {
      const cursor = sqlStorage.exec(sql, ...params);
      return { changes: Number(cursor.rowsWritten ?? 0) };
    },
    transaction(fn) {
      if (txDepth > 0) {
        txDepth++;
        try {
          return fn();
        } finally {
          txDepth--;
        }
      }
      txDepth++;
      try {
        return storage.transactionSync(fn);
      } finally {
        txDepth--;
      }
    },
    close() {
      // Managed by the Durable Object runtime.
    },
  };

  applySchema(store);
  return store;
}
