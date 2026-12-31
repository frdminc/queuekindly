// @ts-check
// Cloudflare Workers + SQLite-backed Durable Objects entrypoint (primary HA target).
// Single-writer transactional SQLite guarantees zero split-brain and independence from any single VPS.
// Scheduled handler writes AES-256-GCM encrypted portable snapshots to R2 (BACKUP_BUCKET).
import { createDoStore } from '../core/store-do.mjs';
import { createR2AudioStore } from '../core/audio-store.mjs';
import { DEFAULT_ASK_ROOT_CERTS, parseRootCertsPem } from '../core/ask-roots.mjs';
import { createAppHandler } from '../core/router.mjs';
import { encryptSnapshot, exportBundle } from '../core/crypto-utils.mjs';
import {
  createMockAdapter,
  createVoiceMonkeyAdapter,
  createWebhookAdapter,
  processIndicatorOutbox,
} from '../core/indicator.mjs';

const DEFAULT_VAULT_NAME = 'primary';

/**
 * Parse runtime env bindings into router config (fail-closed defaults).
 * @param {any} env
 */
function parseEnvConfig(env) {
  const allowedSkillIds = String(env.ASK_SKILL_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  let oauthClients = [];
  if (env.OAUTH_CLIENTS_JSON) {
    oauthClients = JSON.parse(String(env.OAUTH_CLIENTS_JSON));
  }
  return {
    displayName: env.SKILL_DISPLAY_NAME || 'Queue Kindly',
    allowedSkillIds,
    oauthClients,
    cookieSecure: env.COOKIE_SECURE !== 'false',
    sourceUrl: env.SOURCE_URL || 'https://github.com/frdminc/queuekindly',
    operatorName: env.OPERATOR_NAME || '',
    privacyContact: env.PRIVACY_CONTACT || '',
    audioSigningSecret: env.AUDIO_SIGNING_SECRET || '',
    publicOrigin: env.PUBLIC_ORIGIN || '',
  };
}

/**
 * Build indicator adapters from Worker env bindings.
 * @param {any} env
 */
function buildAdapters(env) {
  return env.__indicatorAdapters ?? {
    mock: createMockAdapter(),
    voicemonkey: createVoiceMonkeyAdapter({ token: env.VOICEMONKEY_TOKEN || '' }),
    webhook: createWebhookAdapter({ authToken: env.INDICATOR_WEBHOOK_TOKEN || '' }),
  };
}

export class QueueKindlyVault {
  /**
   * @param {{ storage: { sql: any, transactionSync<T>(fn: () => T): T, setAlarm(ms: number): Promise<void> } }} ctx
   * @param {any} env
   */
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.store = createDoStore(ctx.storage.sql, ctx.storage);
    this.now = env.__now ?? (() => Date.now());
    this.adapters = buildAdapters(env);
    this.audioStore = env.AUDIO_BUCKET ? createR2AudioStore(env.AUDIO_BUCKET) : null;
    this.app = createAppHandler({
      store: this.store,
      audioStore: this.audioStore,
      config: parseEnvConfig(env),
      askVerifierOpts: env.__askVerifierOpts ?? {
        rootCerts: env.ASK_ROOT_CERTS_PEM ? parseRootCertsPem(String(env.ASK_ROOT_CERTS_PEM)) : DEFAULT_ASK_ROOT_CERTS,
      },
      now: this.now,
      onOutboxEnqueued: async () => {
        await this.ctx.storage.setAlarm(this.now() + 250);
      },
    });
  }

  /** @param {Request} request */
  async fetch(request) {
    const url = new URL(request.url);
    // Internal-only snapshot trigger invoked by scheduled() via DO stub (never public).
    if (request.method === 'POST' && url.pathname === '/__internal/backup') {
      if (request.headers.get('x-qk-internal') !== 'scheduled') {
        return new Response('Forbidden', { status: 403 });
      }
      if (!this.env.BACKUP_BUCKET || !this.env.BACKUP_PASSPHRASE) {
        return Response.json({ ok: false, error: 'backup_unconfigured' }, { status: 503 });
      }
      const ts = this.now();
      const pruned = this.app.domain.pruneExpired();
      if (this.env.AUDIO_BUCKET && pruned.prunedAudioKeys.length > 0) {
        for (const audioKey of pruned.prunedAudioKeys) {
          await this.env.AUDIO_BUCKET.delete(audioKey);
        }
      }
      const snapshot = await exportBundle(this.store, this.audioStore, ts);
      const envelope = encryptSnapshot(snapshot, String(this.env.BACKUP_PASSPHRASE));
      const key = `backups/queuekindly-${new Date(ts).toISOString().replace(/[:.]/g, '-')}.enc.json`;
      await this.env.BACKUP_BUCKET.put(key, JSON.stringify(envelope), {
        httpMetadata: { contentType: 'application/json' },
      });
      return Response.json({ ok: true, key, prunedAudioCount: pruned.prunedAudioKeys.length });
    }
    return this.app.handleRequest(request);
  }

  async alarm() {
    const redactSecrets = [this.env.VOICEMONKEY_TOKEN || '', this.env.INDICATOR_WEBHOOK_TOKEN || ''].filter(Boolean);
    await processIndicatorOutbox(this.store, this.adapters, {
      nowMs: this.now(),
      redactSecrets,
    });
    const [next] = this.store.all(
      `SELECT MIN(MAX(next_attempt_at, lease_until)) AS at FROM indicator_outbox WHERE status = 'pending'`,
      [],
    );
    if (next && next.at !== null && next.at !== undefined) {
      await this.ctx.storage.setAlarm(Number(next.at));
    }
  }
}

export default {
  /**
   * @param {Request} request
   * @param {any} env
   */
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/__internal/backup') {
      return new Response('Not found', { status: 404 });
    }
    const id = env.VAULT.idFromName(env.VAULT_NAME || DEFAULT_VAULT_NAME);
    const stub = env.VAULT.get(id);
    return stub.fetch(request);
  },

  /**
   * Scheduled cron trigger for encrypted R2 SQLite snapshot backups.
   * @param {any} _controller
   * @param {any} env
   */
  async scheduled(_controller, env) {
    if (!env.BACKUP_BUCKET || !env.BACKUP_PASSPHRASE) return;
    const id = env.VAULT.idFromName(env.VAULT_NAME || DEFAULT_VAULT_NAME);
    const stub = env.VAULT.get(id);
    await stub.fetch(
      new Request('https://internal.queuekindly.invalid/__internal/backup', {
        method: 'POST',
        headers: { 'x-qk-internal': 'scheduled' },
      }),
    );
  },
};
