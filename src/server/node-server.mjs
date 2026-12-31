// @ts-check
// Self-hosted Node.js HTTP server adapter for QueueKindly (loopback default behind HTTPS proxy).
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSqliteStore } from '../core/store-sqlite.mjs';
import { createFsAudioStore, MAX_AUDIO_BYTES } from '../core/audio-store.mjs';
import { createAppHandler, MAX_BODY_BYTES } from '../core/router.mjs';
import { safeErrorMessage } from '../core/crypto-utils.mjs';
import { createMockAdapter, createVoiceMonkeyAdapter, createWebhookAdapter, processIndicatorOutbox } from '../core/indicator.mjs';

/**
 * Create a Node.js HTTP server wrapping the portable Fetch router.
 * @param {{
 *   dbPath: string,
 *   audioDir?: string,
 *   audioStore?: import('../core/audio-store.mjs').AudioStore | null,
 *   audioSigningSecret?: string,
 *   publicOrigin?: string,
 *   operatorName?: string,
 *   privacyContact?: string,
 *   host?: string,
 *   port?: number,
 *   displayName?: string,
 *   allowedSkillIds?: string[],
 *   oauthClients?: Array<{ clientId: string, clientSecret: string, redirectUris: string[] }>,
 *   cookieSecure?: boolean,
 *   voiceMonkeyToken?: string,
 *   webhookAuthToken?: string,
 *   indicatorAdapters?: Record<string, { send(job: any): Promise<void> }>,
 *   askVerifierOpts?: any,
 *   now?: () => number,
 *   logFn?: (entry: Record<string, any>) => void,
 * }} opts
 */
export function createNodeServer(opts) {
  const store = openSqliteStore(opts.dbPath);
  const audioStore =
    opts.audioStore !== undefined
      ? opts.audioStore
      : opts.audioDir
        ? createFsAudioStore(opts.audioDir)
        : opts.dbPath !== ':memory:'
          ? createFsAudioStore(path.join(path.dirname(path.resolve(opts.dbPath)), 'audio'))
          : null;
  const now = opts.now ?? (() => Date.now());
  const logFn = opts.logFn ?? ((entry) => console.log(JSON.stringify(entry)));
  const adapters = opts.indicatorAdapters ?? {
    mock: createMockAdapter(),
    voicemonkey: createVoiceMonkeyAdapter({ token: opts.voiceMonkeyToken ?? '' }),
    webhook: createWebhookAdapter({ authToken: opts.webhookAuthToken ?? '' }),
  };
  const redactSecrets = [opts.voiceMonkeyToken ?? '', opts.webhookAuthToken ?? ''].filter(Boolean);

  let pumpRunning = false;
  async function pumpOutbox() {
    if (pumpRunning) return;
    pumpRunning = true;
    try {
      await processIndicatorOutbox(store, adapters, { nowMs: now(), redactSecrets });
    } catch (err) {
      logFn({ event: 'background_error', job: 'outbox', error: safeErrorMessage(err, redactSecrets) });
    } finally {
      pumpRunning = false;
    }
  }

  const app = createAppHandler({
    store,
    audioStore,
    config: {
      displayName: opts.displayName,
      allowedSkillIds: opts.allowedSkillIds ?? [],
      oauthClients: opts.oauthClients ?? [],
      cookieSecure: opts.cookieSecure !== false,
      operatorName: opts.operatorName ?? '',
      privacyContact: opts.privacyContact ?? '',
      audioSigningSecret: opts.audioSigningSecret ?? '',
      publicOrigin: opts.publicOrigin ?? '',
    },
    askVerifierOpts: opts.askVerifierOpts,
    now,
    onOutboxEnqueued: () => {
      void pumpOutbox();
    },
  });

  const server = http.createServer(async (req, res) => {
    const start = Date.now();
    const rawUrl = req.url || '/';
    const safePath = rawUrl.split('?')[0];
    const maxBytes =
      req.method === 'POST' && safePath === '/api/drafts/voice-memo' ? MAX_AUDIO_BYTES : MAX_BODY_BYTES;
    try {
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += b.byteLength;
        if (total > maxBytes) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'payload_too_large' }));
          logFn({ method: req.method, path: safePath, status: 413, ms: Date.now() - start });
          return;
        }
        chunks.push(b);
      }

      const host = req.headers.host || '127.0.0.1';
      const proto = opts.cookieSecure === false ? 'http' : 'https';
      const fullUrl = `${proto}://${host}${rawUrl}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else if (typeof v === 'string') {
          headers.set(k, v);
        }
      }

      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const webReq = new Request(fullUrl, {
        method: req.method,
        headers,
        body: hasBody ? Buffer.concat(chunks) : undefined,
      });

      const webRes = await app.handleRequest(webReq);
      /** @type {Record<string, string | string[]>} */
      const outHeaders = {};
      const setCookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
      for (const [k, v] of webRes.headers.entries()) {
        if (k.toLowerCase() === 'set-cookie') continue;
        outHeaders[k] = v;
      }
      if (setCookies.length > 0) {
        outHeaders['set-cookie'] = setCookies;
      }
      res.writeHead(webRes.status, outHeaders);
      const outBuf = Buffer.from(await webRes.arrayBuffer());
      res.end(outBuf);

      // Redacted access log: NEVER logs query strings, bodies, cookies, or auth tokens.
      logFn({ method: req.method, path: safePath, status: webRes.status, ms: Date.now() - start });
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal_error' }));
      } else {
        res.end();
      }
      logFn({ method: req.method, path: safePath, status: 500, ms: Date.now() - start });
    }
  });

  const outboxTimer = setInterval(() => {
    void pumpOutbox();
  }, 15_000);
  outboxTimer.unref();

  async function runPruneAndCleanup() {
    const pruned = app.domain.pruneExpired();
    const cleanup = await app.domain.drainAudioCleanup(audioStore, { redactSecrets });
    for (const f of cleanup.failed) {
      logFn({ event: 'audio_cleanup_error', audioKey: f.audioKey, error: f.error });
    }
    return { pruned, cleanup };
  }

  const pruneTimer = setInterval(async () => {
    try {
      await runPruneAndCleanup();
    } catch (err) {
      logFn({ event: 'background_error', job: 'prune', error: safeErrorMessage(err, redactSecrets) });
    }
  }, 60 * 60 * 1000);
  pruneTimer.unref();

  async function listen() {
    const bindHost = opts.host ?? '127.0.0.1';
    const bindPort = opts.port ?? 8787;
    await new Promise((resolve) => server.listen(bindPort, bindHost, resolve));
    const addr = server.address();
    return typeof addr === 'object' && addr ? addr : { address: bindHost, port: bindPort };
  }

  async function close() {
    clearInterval(outboxTimer);
    clearInterval(pruneTimer);
    await new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve(undefined))));
    store.close();
  }

  return { server, store, audioStore, domain: app.domain, pumpOutbox, runPruneAndCleanup, listen, close };
}

function loadOAuthClientsFromEnv() {
  const raw = process.env.OAUTH_CLIENTS_JSON;
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('OAUTH_CLIENTS_JSON must be a JSON array');
  return parsed;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dbPath = process.env.DB_PATH || './data/queuekindly.sqlite';
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 8787);
  const allowedSkillIds = (process.env.ASK_SKILL_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const instance = createNodeServer({
    dbPath,
    audioDir: process.env.AUDIO_DIR || undefined,
    audioSigningSecret: process.env.AUDIO_SIGNING_SECRET || '',
    publicOrigin: process.env.PUBLIC_ORIGIN || '',
    operatorName: process.env.OPERATOR_NAME || '',
    privacyContact: process.env.PRIVACY_CONTACT || '',
    host,
    port,
    displayName: process.env.SKILL_DISPLAY_NAME || 'Queue Kindly',
    allowedSkillIds,
    oauthClients: loadOAuthClientsFromEnv(),
    cookieSecure: process.env.COOKIE_SECURE !== 'false',
    voiceMonkeyToken: process.env.VOICEMONKEY_TOKEN || '',
    webhookAuthToken: process.env.INDICATOR_WEBHOOK_TOKEN || '',
  });

  const addr = await instance.listen();
  console.log(JSON.stringify({ event: 'listening', host: addr.address, port: addr.port }));

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
