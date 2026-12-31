// @ts-check
// Durable indicator outbox dispatcher and household-safe adapters.
// Sends ONLY desired state ('off' | 'yellow' | 'urgent') and target name — NEVER message bodies or secrets.
import { safeErrorMessage } from './crypto-utils.mjs';

const MAX_BACKOFF_MS = 300_000;
const BASE_BACKOFF_MS = 2_000;
const DEFAULT_LEASE_MS = 30_000;

/**
 * In-memory mock adapter recording transitions without network calls.
 * @param {Array<{ target: string, state: string, transitionId: string, at: number }>} [journal]
 */
export function createMockAdapter(journal = []) {
  return {
    journal,
    /** @param {{ target: any, state: string, transitionId: string, nowMs: number }} job */
    async send(job) {
      journal.push({
        target: job.target.targetName,
        state: job.state,
        transitionId: job.transitionId,
        at: job.nowMs,
      });
    },
  };
}

/**
 * Voice Monkey routine-trigger adapter (https://voicemonkey.io/docs/api/trigger).
 * Secrets come strictly from runtime env/target config and are never included in errors or logs.
 * @param {{ fetchImpl?: typeof fetch, token?: string, baseUrl?: string }} [opts]
 */
export function createVoiceMonkeyAdapter(opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const baseUrl = (opts.baseUrl ?? 'https://api-v2.voicemonkey.io/trigger').replace(/\/$/, '');
  const defaultToken = opts.token ?? '';

  return {
    /** @param {{ target: any, state: 'off' | 'yellow' | 'urgent', transitionId: string }} job */
    async send(job) {
      const cfg = job.target.config ?? {};
      const token = cfg.token || defaultToken;
      const device = cfg.triggers?.[job.state];
      if (!token || !device) {
        throw new Error(`Voice Monkey target "${job.target.targetName}" missing token or trigger for state ${job.state}`);
      }
      const res = await fetchImpl(baseUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ device, monkey: device }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        throw new Error(`Voice Monkey HTTP ${res.status}`);
      }
    },
  };
}

/**
 * Generic HTTPS webhook adapter (e.g., Home Assistant webhook or custom relay).
 * @param {{ fetchImpl?: typeof fetch, authToken?: string }} [opts]
 */
export function createWebhookAdapter(opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const defaultAuth = opts.authToken ?? '';

  return {
    /** @param {{ target: any, state: 'off' | 'yellow' | 'urgent', transitionId: string, nowMs: number }} job */
    async send(job) {
      const cfg = job.target.config ?? {};
      const url = cfg.url;
      if (!url || typeof url !== 'string') {
        throw new Error(`Webhook target "${job.target.targetName}" missing URL`);
      }
      const token = cfg.authToken || defaultAuth;
      /** @type {Record<string, string>} */
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;

      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          event: 'indicator.transition',
          state: job.state,
          target: job.target.targetName,
          transitionId: job.transitionId,
          at: job.nowMs,
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        throw new Error(`Webhook HTTP ${res.status}`);
      }
    },
  };
}

/**
 * Claim and dispatch due indicator outbox jobs with leases and bounded exponential backoff.
 * Safe across concurrent workers and Cloudflare Durable Object alarms.
 *
 * @param {import('./store-sqlite.mjs').SqlStore} store
 * @param {Record<string, { send(job: any): Promise<void> }>} adapters
 * @param {{ nowMs?: number, leaseMs?: number, limit?: number, redactSecrets?: string[] }} [opts]
 */
export async function processIndicatorOutbox(store, adapters, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const leaseMs = opts.leaseMs ?? DEFAULT_LEASE_MS;
  const limit = Math.max(1, Math.min(25, Number(opts.limit ?? 10)));
  const redactSecrets = opts.redactSecrets ?? [];

  /** @type {any[]} */
  const claimed = store.transaction(() => {
    const due = store.all(
      `SELECT * FROM indicator_outbox
       WHERE status = 'pending' AND next_attempt_at <= ? AND lease_until <= ?
       ORDER BY created_at ASC LIMIT ?`,
      [nowMs, nowMs, limit],
    );
    for (const row of due) {
      store.run(
        `UPDATE indicator_outbox SET lease_until = ?, attempts = attempts + 1 WHERE id = ?`,
        [nowMs + leaseMs, row.id],
      );
      row.attempts = Number(row.attempts) + 1;
    }
    return due;
  });

  let delivered = 0;
  let retried = 0;
  let failed = 0;
  let nextAlarmMs = null;

  for (const job of claimed) {
    // Supersede stale retried jobs whose desired_state no longer matches current indicator_state.
    const stateRow = store.get(
      `SELECT desired_state FROM indicator_state WHERE principal_id = ?`,
      [job.principal_id],
    );
    if (stateRow && stateRow.desired_state !== job.desired_state) {
      store.run(
        `UPDATE indicator_outbox SET status = 'superseded', lease_until = 0, completed_at = ?, last_error = NULL WHERE id = ?`,
        [nowMs, job.id],
      );
      continue;
    }

    const targets = store.all(
      `SELECT * FROM indicator_targets WHERE principal_id = ? AND enabled = 1 ORDER BY target_name ASC`,
      [job.principal_id],
    );

    if (targets.length === 0) {
      store.transaction(() => {
        store.run(
          `UPDATE indicator_outbox SET status = 'delivered', lease_until = 0, completed_at = ? WHERE id = ?`,
          [nowMs, job.id],
        );
        store.run(
          `UPDATE indicator_state SET delivered_state = ?, updated_at = ? WHERE principal_id = ? AND desired_state = ?`,
          [job.desired_state, nowMs, job.principal_id, job.desired_state],
        );
      });
      delivered++;
      continue;
    }

    const secrets = [...redactSecrets];
    for (const t of targets) {
      try {
        const c = JSON.parse(t.config_json);
        if (c.token) secrets.push(String(c.token));
        if (c.authToken) secrets.push(String(c.authToken));
      } catch {
        // Ignore malformed config JSON.
      }
    }

    /** @type {string[]} */
    const targetErrors = [];
    for (const rawTarget of targets) {
      const prevDelivery = store.get(
        `SELECT status FROM indicator_outbox_deliveries WHERE outbox_id = ? AND target_id = ?`,
        [job.id, rawTarget.id],
      );
      if (prevDelivery && prevDelivery.status === 'delivered') {
        continue;
      }

      try {
        const adapter = adapters[rawTarget.adapter];
        if (!adapter) {
          throw new Error(`No adapter configured for ${rawTarget.adapter}`);
        }
        const config = JSON.parse(rawTarget.config_json);
        await adapter.send({
          target: {
            id: rawTarget.id,
            adapter: rawTarget.adapter,
            targetName: rawTarget.target_name,
            config,
          },
          state: job.desired_state,
          transitionId: job.id,
          nowMs,
        });
        store.transaction(() => {
          store.run(
            `INSERT INTO indicator_outbox_deliveries (outbox_id, target_id, status, attempts, delivered_at, last_error)
             VALUES (?, ?, 'delivered', 1, ?, NULL)
             ON CONFLICT(outbox_id, target_id) DO UPDATE SET
               status = 'delivered',
               attempts = attempts + 1,
               delivered_at = excluded.delivered_at,
               last_error = NULL`,
            [job.id, rawTarget.id, nowMs],
          );
          store.run(
            `INSERT INTO indicator_target_state (target_id, delivered_state, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(target_id) DO UPDATE SET
               delivered_state = excluded.delivered_state,
               updated_at = excluded.updated_at`,
            [rawTarget.id, job.desired_state, nowMs],
          );
        });
      } catch (err) {
        const message = safeErrorMessage(err, secrets);
        targetErrors.push(`${rawTarget.target_name}: ${message}`);
        store.transaction(() => {
          store.run(
            `INSERT INTO indicator_outbox_deliveries (outbox_id, target_id, status, attempts, delivered_at, last_error)
             VALUES (?, ?, 'failed', 1, NULL, ?)
             ON CONFLICT(outbox_id, target_id) DO UPDATE SET
               status = 'failed',
               attempts = attempts + 1,
               last_error = excluded.last_error`,
            [job.id, rawTarget.id, message],
          );
          store.run(
            `INSERT INTO indicator_target_state (target_id, delivered_state, updated_at)
             VALUES (?, 'unknown', ?)
             ON CONFLICT(target_id) DO UPDATE SET
               delivered_state = 'unknown',
               updated_at = excluded.updated_at`,
            [rawTarget.id, nowMs],
          );
        });
      }
    }

    if (targetErrors.length === 0) {
      store.transaction(() => {
        store.run(
          `UPDATE indicator_outbox SET status = 'delivered', lease_until = 0, completed_at = ?, last_error = NULL WHERE id = ?`,
          [nowMs, job.id],
        );
        store.run(
          `UPDATE indicator_state SET delivered_state = ?, updated_at = ? WHERE principal_id = ? AND desired_state = ?`,
          [job.desired_state, nowMs, job.principal_id, job.desired_state],
        );
      });
      delivered++;
    } else {
      const summary = safeErrorMessage(targetErrors.join('; '), secrets);
      store.transaction(() => {
        store.run(
          `UPDATE indicator_state SET delivered_state = 'unknown', updated_at = ? WHERE principal_id = ? AND desired_state = ?`,
          [nowMs, job.principal_id, job.desired_state],
        );
        if (job.attempts >= Number(job.max_attempts)) {
          store.run(
            `UPDATE indicator_outbox SET status = 'failed', lease_until = 0, completed_at = ?, last_error = ? WHERE id = ?`,
            [nowMs, summary, job.id],
          );
          failed++;
        } else {
          const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (job.attempts - 1));
          const nextAt = nowMs + backoff;
          store.run(
            `UPDATE indicator_outbox SET next_attempt_at = ?, lease_until = 0, last_error = ? WHERE id = ?`,
            [nextAt, summary, job.id],
          );
          nextAlarmMs = nextAlarmMs === null ? nextAt : Math.min(nextAlarmMs, nextAt);
          retried++;
        }
      });
    }
  }

  return { claimed: claimed.length, delivered, retried, failed, nextAlarmMs };
}
