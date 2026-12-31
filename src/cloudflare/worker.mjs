// @ts-check
// Cloudflare Workers + SQLite-backed Durable Objects entrypoint (primary HA target).
// Single-writer transactional SQLite guarantees zero split-brain and independence from any single VPS.
// Scheduled handler writes AES-256-GCM encrypted portable snapshots to R2 (BACKUP_BUCKET).
import { createDoStore } from '../core/store-do.mjs';
import { createR2AudioStore } from '../core/audio-store.mjs';
import { DEFAULT_ASK_ROOT_CERTS, parseRootCertsPem } from '../core/ask-roots.mjs';
import { createAppHandler } from '../core/router.mjs';
import { DomainError } from '../core/domain.mjs';
import {
  decryptSnapshot,
  encryptSnapshot,
  exportBundle,
  importBundle,
  safeErrorMessage,
  timingSafeEqualStr,
} from '../core/crypto-utils.mjs';
import {
  createMockAdapter,
  createVoiceMonkeyAdapter,
  createWebhookAdapter,
  processIndicatorOutbox,
} from '../core/indicator.mjs';

const DEFAULT_VAULT_NAME = 'primary';
const ADMIN_MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Authorize optional temporary /__admin/op requests (disabled -> 404 by default).
 * @param {Request} request
 * @param {any} env
 */
function authorizeAdmin(request, env) {
  const token = env.ADMIN_TOKEN;
  if (typeof token !== 'string' || token.length < 32) {
    return { ok: false, status: 404, error: 'not_found' };
  }
  const url = new URL(request.url);
  if (env.COOKIE_SECURE !== 'false' && url.protocol !== 'https:') {
    return { ok: false, status: 403, error: 'https_required' };
  }
  if (request.method.toUpperCase() !== 'POST') {
    return { ok: false, status: 405, error: 'method_not_allowed' };
  }
  const auth = request.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (!m || !timingSafeEqualStr(m[1], token)) {
    return { ok: false, status: 403, error: 'forbidden' };
  }
  return { ok: true, status: 200, error: '' };
}

/**
 * Read bounded JSON request body (streaming cancel on overflow -> 413, bad JSON -> 400).
 * @param {Request} request
 * @param {number} maxBytes
 */
async function readBoundedJson(request, maxBytes) {
  const lenHeader = request.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > maxBytes) {
    throw new DomainError('payload_too_large', 'Request body too large.', 413);
  }
  /** @type {Uint8Array} */
  let rawBytes;
  if (!request.body || typeof request.body.getReader !== 'function') {
    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new DomainError('payload_too_large', 'Request body too large.', 413);
    }
    rawBytes = buf;
  } else {
    const reader = request.body.getReader();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new DomainError('payload_too_large', 'Request body too large.', 413);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    rawBytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      rawBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  try {
    const parsed = JSON.parse(Buffer.from(rawBytes).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON object required');
    }
    return parsed;
  } catch {
    throw new DomainError('invalid_json', 'Malformed JSON body.', 400);
  }
}

/**
 * Redact token fields from an indicator target before returning via admin/CLI outputs.
 * @param {any} target
 */
function redactIndicatorTarget(target) {
  const cfg = target?.config && typeof target.config === 'object' ? { ...target.config } : {};
  if (Object.hasOwn(cfg, 'token')) cfg.token = '[REDACTED]';
  if (Object.hasOwn(cfg, 'authToken')) cfg.authToken = '[REDACTED]';
  return { ...target, config: cfg };
}

/** @param {number} status @param {any} body */
function noStoreJson(status, body) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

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
    // Optional temporary DO provisioning / encrypted-restore endpoint (404 unless ADMIN_TOKEN >= 32 chars).
    if (url.pathname === '/__admin/op') {
      const auth = authorizeAdmin(request, this.env);
      if (!auth.ok) {
        return noStoreJson(auth.status, { ok: false, error: auth.error });
      }
      const redactSecrets = [this.env.ADMIN_TOKEN || '', this.env.BACKUP_PASSPHRASE || ''].filter(Boolean);
      try {
        const body = await readBoundedJson(request, ADMIN_MAX_BODY_BYTES);
        const action = typeof body.action === 'string' ? body.action : '';
        if (action === 'create_user') {
          const user = this.app.domain.createPrincipal({
            handle: body.handle,
            displayName: body.displayName,
            password: body.password,
          });
          return noStoreJson(201, {
            ok: true,
            action: 'create_user',
            id: user.id,
            handle: user.handle,
            displayName: user.displayName,
          });
        }
        if (action === 'link_contact') {
          const owner = this.app.domain.getPrincipalByHandle(String(body.ownerHandle ?? ''));
          const contact = this.app.domain.getPrincipalByHandle(String(body.contactHandle ?? ''));
          if (!owner || !contact) {
            return noStoreJson(404, { ok: false, error: 'principal_not_found' });
          }
          this.app.domain.addContact(owner.id, contact.id, String(body.label ?? contact.displayName), {
            setDefault: Boolean(body.setDefault),
          });
          return noStoreJson(200, {
            ok: true,
            action: 'link_contact',
            owner: owner.handle,
            contact: contact.handle,
            label: String(body.label ?? contact.displayName),
          });
        }
        if (action === 'revoke_alexa') {
          const user = this.app.domain.getPrincipalByHandle(String(body.handle ?? ''));
          if (!user) return noStoreJson(404, { ok: false, error: 'principal_not_found' });
          const revoked = this.app.domain.revokeAlexaAccess(user.id);
          return noStoreJson(200, { ok: true, action: 'revoke_alexa', handle: user.handle, ...revoked });
        }
        if (action === 'delete_user') {
          const user = this.app.domain.getPrincipalByHandle(String(body.handle ?? ''));
          if (!user) return noStoreJson(404, { ok: false, error: 'principal_not_found' });
          const result = this.app.domain.deletePrincipal(user.id);
          const cleanup = await this.app.domain.drainAudioCleanup(this.audioStore, { redactSecrets });
          return noStoreJson(200, { ok: true, action: 'delete_user', handle: user.handle, ...result, cleanup });
        }
        if (action === 'upsert_indicator_target') {
          const user = this.app.domain.getPrincipalByHandle(String(body.handle ?? ''));
          if (!user) return noStoreJson(404, { ok: false, error: 'principal_not_found' });
          const id = this.app.domain.upsertIndicatorTarget(user.id, {
            id: typeof body.id === 'string' && body.id.length > 0 ? body.id : undefined,
            adapter: body.adapter,
            targetName: body.targetName,
            config: body.config,
            enabled: body.enabled,
          });
          const pending = this.store.get(
            `SELECT 1 AS ok FROM indicator_outbox WHERE principal_id = ? AND status = 'pending' LIMIT 1`,
            [user.id],
          );
          if (pending) {
            await this.ctx.storage.setAlarm(this.now() + 250);
          }
          return noStoreJson(200, {
            ok: true,
            action: 'upsert_indicator_target',
            id,
            handle: user.handle,
            adapter: body.adapter,
            targetName: body.targetName,
            enabled: body.enabled !== false,
          });
        }
        if (action === 'list_indicator_targets') {
          const user = this.app.domain.getPrincipalByHandle(String(body.handle ?? ''));
          if (!user) return noStoreJson(404, { ok: false, error: 'principal_not_found' });
          const targets = this.app.domain.listIndicatorTargets(user.id).map(redactIndicatorTarget);
          return noStoreJson(200, {
            ok: true,
            action: 'list_indicator_targets',
            handle: user.handle,
            targets,
          });
        }
        if (action === 'import_encrypted') {
          if (!this.env.BACKUP_PASSPHRASE) {
            return noStoreJson(503, { ok: false, error: 'backup_unconfigured' });
          }
          const snap = decryptSnapshot(body.envelope, String(this.env.BACKUP_PASSPHRASE));
          const res = await importBundle(this.store, this.audioStore, snap, {
            replace: body.replace !== false,
          });
          return noStoreJson(200, { ok: true, action: 'import_encrypted', ...res });
        }
        return noStoreJson(400, { ok: false, error: 'unknown_action' });
      } catch (err) {
        if (err instanceof DomainError) {
          return noStoreJson(err.status, { ok: false, error: err.message, code: err.code });
        }
        return noStoreJson(400, { ok: false, error: safeErrorMessage(err, redactSecrets) });
      }
    }
    // Internal-only snapshot trigger invoked by scheduled() via DO stub (never public).
    if (request.method === 'POST' && url.pathname === '/__internal/backup') {
      if (request.headers.get('x-qk-internal') !== 'scheduled') {
        return new Response('Forbidden', { status: 403 });
      }
      if (!this.env.BACKUP_BUCKET || !this.env.BACKUP_PASSPHRASE) {
        return Response.json({ ok: false, error: 'backup_unconfigured' }, { status: 503 });
      }
      const ts = this.now();
      this.app.domain.pruneExpired();
      let cleanup = { deleted: [], skippedReferenced: [], failed: [], remaining: 0 };
      try {
        cleanup = await this.app.domain.drainAudioCleanup(this.audioStore);
      } catch {
        // Never allow blob cleanup errors to abort the encrypted snapshot backup.
      }
      const snapshot = await exportBundle(this.store, this.audioStore, ts);
      const envelope = encryptSnapshot(snapshot, String(this.env.BACKUP_PASSPHRASE));
      const key = `backups/queuekindly-${new Date(ts).toISOString().replace(/[:.]/g, '-')}.enc.json`;
      await this.env.BACKUP_BUCKET.put(key, JSON.stringify(envelope), {
        httpMetadata: { contentType: 'application/json' },
      });
      return Response.json({
        ok: true,
        key,
        prunedAudioCount: cleanup.deleted.length,
        audioCleanupFailed: cleanup.failed.length,
        audioCleanupRemaining: cleanup.remaining,
      });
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
    if (url.pathname === '/__admin/op') {
      const auth = authorizeAdmin(request, env);
      if (!auth.ok) {
        return noStoreJson(auth.status, { ok: false, error: auth.error });
      }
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
