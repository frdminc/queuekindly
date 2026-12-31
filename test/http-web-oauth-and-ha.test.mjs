import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openSqliteStore } from '../src/core/store-sqlite.mjs';
import { createDomain } from '../src/core/domain.mjs';
import { decryptSnapshot, encryptSnapshot, exportSnapshot, importSnapshot, pkceS256 } from '../src/core/crypto-utils.mjs';
import { createWebhookAdapter, processIndicatorOutbox } from '../src/core/indicator.mjs';
import { createNodeServer } from '../src/server/node-server.mjs';
import workerDefault, { QueueKindlyVault } from '../src/cloudflare/worker.mjs';
import { createTestAskPki } from './helpers/x509-test-ca.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Faithful mock of Cloudflare Durable Object SQLite storage backed by node:sqlite. */
function createMockDoCtx() {
  const backing = openSqliteStore(':memory:');
  let alarmAt = null;
  return {
    backing,
    getAlarmAt: () => alarmAt,
    ctx: {
      storage: {
        sql: {
          exec(sql, ...params) {
            const trimmed = sql.trim();
            if (params.length === 0 && /^(CREATE|PRAGMA|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/i.test(trimmed)) {
              backing.exec(sql);
              return { toArray: () => [], rowsWritten: 0 };
            }
            if (/^\s*SELECT\b/i.test(trimmed)) {
              const rows = backing.all(sql, params);
              return { toArray: () => rows, rowsWritten: 0 };
            }
            const res = backing.run(sql, params);
            return { toArray: () => [], rowsWritten: res.changes };
          },
        },
        transactionSync(fn) {
          return backing.transaction(fn);
        },
        async setAlarm(ms) {
          alarmAt = ms;
        },
      },
    },
  };
}

test('Node HTTP server: health/ready, Silk UI CSP & AGPL §13, OAuth 2.0 Household linking, CSRF, signed ASK POST', async (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, 'qk.sqlite');
  const nowMs = Date.now();
  const pki = createTestAskPki({ nowMs });
  const logs = [];
  const skillId = 'amzn1.ask.skill.http-test';
  const redirectUri = 'https://layla.amazon.com/api/skill/link/TEST';
  const oauthClient = { clientId: 'alexa-client', clientSecret: 'super-secret-oauth-client', redirectUris: [redirectUri] };

  const srv = createNodeServer({
    dbPath,
    host: '127.0.0.1',
    port: 0,
    displayName: 'Queue Kindly',
    allowedSkillIds: [skillId],
    oauthClients: [oauthClient],
    cookieSecure: false,
    askVerifierOpts: {
      fetchCertChain: async () => pki.validChainPem,
      rootCerts: [pki.rootPem],
    },
    now: () => nowMs,
    logFn: (e) => logs.push(e),
  });

  const alice = srv.domain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const bob = srv.domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  srv.domain.addContact(alice.id, bob.id, 'Bob', { setDefault: true });
  srv.domain.addContact(bob.id, alice.id, 'Alice', { setDefault: true });

  const addr = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } catch {}
  });
  const base = `http://127.0.0.1:${addr.port}`;

  // Health & readiness
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  const ready = await fetch(`${base}/readyz`);
  assert.equal(ready.status, 200);
  assert.equal((await ready.json()).schemaVersion, 1);

  // Unsigned /alexa MUST fail with 400.
  const badAsk = await fetch(`${base}/alexa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: '1.0', request: { type: 'LaunchRequest' } }),
  });
  assert.equal(badAsk.status, 400);

  // Login as Alice via form.
  const loginRes = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ handle: 'alice', password: 'alice-password-123', next: '/' }),
  });
  assert.equal(loginRes.status, 303);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  // Silk/web UI carries strict CSP, send-first heading, and AGPL §13 Corresponding Source link.
  const homeRes = await fetch(`${base}/`, { headers: { Cookie: cookie } });
  assert.equal(homeRes.status, 200);
  assert.match(homeRes.headers.get('content-security-policy'), /default-src 'self'/);
  const html = await homeRes.text();
  assert.match(html, /1\. Send a note/);
  assert.match(html, /2\. Waiting messages/);
  assert.match(html, /AGPL-3\.0-or-later/);
  assert.match(html, /https:\/\/github\.com\/frdminc\/queuekindly/);
  const csrf = html.match(/meta name="csrf-token" content="([^"]+)"/)[1];

  // Mutating API without CSRF MUST fail 403.
  const noCsrf = await fetch(`${base}/api/drafts/review`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Nope' }),
  });
  assert.equal(noCsrf.status, 403);

  // Two-step Review -> Disarm (Edit preserves paused draft) -> Re-review -> Deliver with Idempotency-Key.
  const revRes = await fetch(`${base}/api/drafts/review`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Private web note' }),
  });
  const { draft: initialDraft } = await revRes.json();
  const disarmRes = await fetch(`${base}/api/drafts/disarm`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf },
  });
  assert.equal(disarmRes.status, 200);
  assert.equal((await disarmRes.json()).draft.text, 'Private web note');
  const blockedDeliver = await fetch(`${base}/api/drafts/deliver`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    body: JSON.stringify({ draftId: initialDraft.id, revision: initialDraft.revision, nonce: initialDraft.nonce }),
  });
  assert.equal((await blockedDeliver.json()).status, 'review_required');

  // Re-review to get a fresh confirmation window and deliver.
  const rev2 = await fetch(`${base}/api/drafts/review`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Private web note' }),
  });
  const { draft } = await rev2.json();
  const del1 = await fetch(`${base}/api/drafts/deliver`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json', 'Idempotency-Key': 'k1' },
    body: JSON.stringify({ draftId: draft.id, revision: draft.revision, nonce: draft.nonce }),
  });
  const del2 = await fetch(`${base}/api/drafts/deliver`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json', 'Idempotency-Key': 'k1' },
    body: JSON.stringify({ draftId: draft.id, revision: draft.revision, nonce: draft.nonce }),
  });
  assert.equal((await del1.json()).status, 'sent');
  assert.equal((await del2.json()).status, 'sent');
  assert.equal(srv.domain.getInbox(bob.id).length, 1);

  // Reusing the same Idempotency-Key on a different endpoint must NOT replay the deliver receipt.
  const crossIdem = await fetch(`${base}/api/messages/nonexistent/ack`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Idempotency-Key': 'k1' },
  });
  assert.equal(crossIdem.status, 404);

  // Malformed JSON must return HTTP 400 (never 500).
  const badApiJson = await fetch(`${base}/api/drafts/review`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    body: '{bad json',
  });
  assert.equal(badApiJson.status, 400);
  const badOauthJson = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{bad json',
  });
  assert.equal(badOauthJson.status, 400);

  // GET /oauth/authorize without response_type=code must fail 400.
  const badAuthz = await fetch(
    `${base}/oauth/authorize?client_id=${encodeURIComponent(oauthClient.clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    { headers: { Cookie: cookie } },
  );
  assert.equal(badAuthz.status, 400);

  // OAuth 2.0 Authorization Code + PKCE flow for Bob.
  const bobLogin = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ handle: 'bob', password: 'bob-password-123', next: '/' }),
  });
  const bobCookie = bobLogin.headers.get('set-cookie').split(';')[0];
  const bobHtml = await (await fetch(`${base}/`, { headers: { Cookie: bobCookie } })).text();
  const bobCsrf = bobHtml.match(/meta name="csrf-token" content="([^"]+)"/)[1];
  const verifier = 'test-pkce-verifier-string-1234567890';
  const challenge = pkceS256(verifier);

  const authz = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: bobCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      csrf: bobCsrf,
      client_id: oauthClient.clientId,
      redirect_uri: redirectUri,
      state: 'xyz',
      scope: 'queuekindly',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      decision: 'allow',
    }),
  });
  assert.equal(authz.status, 302);
  const loc = new URL(authz.headers.get('location'));
  assert.equal(loc.searchParams.get('state'), 'xyz');
  const code = loc.searchParams.get('code');

  const tokRes = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${oauthClient.clientId}:${oauthClient.clientSecret}`).toString('base64'),
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  assert.equal(tokRes.status, 200);
  const { access_token: bobAccessToken, refresh_token: bobRefreshToken } = await tokRes.json();

  // Signed ASK POST /alexa using Bob's OAuth token reads Bob's waiting note.
  const askBody = JSON.stringify({
    version: '1.0',
    session: {
      sessionId: 'amzn1.echo-api.session.bob',
      application: { applicationId: skillId },
      user: { userId: 'amzn1.ask.account.BOB', accessToken: bobAccessToken },
    },
    context: {
      System: {
        application: { applicationId: skillId },
        user: { userId: 'amzn1.ask.account.BOB', accessToken: bobAccessToken },
        device: { supportedInterfaces: {} },
      },
    },
    request: {
      type: 'IntentRequest',
      requestId: 'amzn1.echo-api.request.bob-listen',
      timestamp: new Date(nowMs).toISOString(),
      intent: { name: 'ListenIntent', slots: {} },
    },
  });
  const askRes = await fetch(`${base}/alexa`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      SignatureCertChainUrl: 'https://s3.amazonaws.com/echo.api/cert-test.pem',
      'Signature-256': pki.signBody(askBody),
    },
    body: askBody,
  });
  assert.equal(askRes.status, 200);
  const askJson = await askRes.json();
  assert.match(askJson.response.outputSpeech.ssml, /Private web note/);

  // Refresh token rotation invalidates old refresh token.
  const ref1 = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${oauthClient.clientId}:${oauthClient.clientSecret}`).toString('base64'),
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: bobRefreshToken }),
  });
  assert.equal(ref1.status, 200);
  const ref2 = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${oauthClient.clientId}:${oauthClient.clientSecret}`).toString('base64'),
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: bobRefreshToken }),
  });
  assert.equal(ref2.status, 400);

  // Confirm logs never contain message content or tokens.
  const logBlob = JSON.stringify(logs);
  assert.doesNotMatch(logBlob, /Private web note/);
  assert.doesNotMatch(logBlob, /alice-password-123/);
  assert.doesNotMatch(logBlob, new RegExp(bobAccessToken));
});

test('Durable SQLite restart, native backup, and AES-256-GCM encrypted export/restore', (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, 'live.sqlite');
  const backupPath = path.join(dir, 'backup.sqlite');
  const restoredPath = path.join(dir, 'restored.sqlite');

  const s1 = openSqliteStore(dbPath);
  const d1 = createDomain(s1);
  const a = d1.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const b = d1.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  d1.addContact(a.id, b.id, 'Bob', { setDefault: true });
  d1.addContact(b.id, a.id, 'Alice', { setDefault: true });
  d1.saveDraft(a.id, { text: 'Survives restart', mode: 'web' });
  const draft = d1.getDraft(a.id);
  d1.deliverDraft(a.id, { mode: 'web', draftId: draft.id, revision: draft.revision, nonce: draft.nonce });
  s1.backupToFile(backupPath);
  const encrypted = encryptSnapshot(exportSnapshot(s1), 'very-strong-passphrase-123');
  assert.doesNotMatch(JSON.stringify(encrypted), /Survives restart/);
  s1.close();

  // Reopen confirms restart durability.
  const s2 = openSqliteStore(dbPath);
  assert.equal(createDomain(s2).getInbox(b.id)[0].text, 'Survives restart');
  s2.close();

  // Native backup file opens cleanly.
  const sBak = openSqliteStore(backupPath);
  assert.equal(createDomain(sBak).getInbox(b.id)[0].text, 'Survives restart');
  sBak.close();

  // Encrypted snapshot decrypts and restores into a fresh database (including self-FK default_recipient_id!).
  const sRes = openSqliteStore(restoredPath);
  importSnapshot(sRes, decryptSnapshot(encrypted, 'very-strong-passphrase-123'), { replace: true });
  const dRes = createDomain(sRes);
  assert.equal(dRes.getInbox(b.id)[0].text, 'Survives restart');
  assert.equal(dRes.getPrincipal(a.id).defaultRecipientId, b.id);
  assert.equal(dRes.getPrincipal(b.id).defaultRecipientId, a.id);
  assert.throws(() => decryptSnapshot(encrypted, 'wrong-passphrase-123'));
  sRes.close();
});

test('Indicator outbox retries 503 -> 200 with backoff and never leaks message text or tokens', async (t) => {
  const received = [];
  let attempts = 0;
  const webhookSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    attempts++;
    if (attempts === 1) {
      res.writeHead(503);
      res.end('temporary outage secret-lamp-token');
      return;
    }
    received.push({ auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise((r) => webhookSrv.listen(0, '127.0.0.1', r));
  t.after(() => webhookSrv.close());
  const port = webhookSrv.address().port;

  let nowMs = 1_700_000_000_000;
  const store = openSqliteStore(':memory:');
  const domain = createDomain(store, { now: () => nowMs });
  const a = domain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const b = domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  domain.addContact(a.id, b.id, 'Bob', { setDefault: true });
  domain.upsertIndicatorTarget(b.id, {
    adapter: 'webhook',
    targetName: 'kitchen-flex',
    config: { url: `http://127.0.0.1:${port}/hook`, authToken: 'secret-lamp-token' },
  });

  domain.saveDraft(a.id, { text: 'SUPER SECRET BODY', mode: 'web' });
  const d = domain.getDraft(a.id);
  domain.deliverDraft(a.id, { mode: 'web', draftId: d.id, revision: d.revision, nonce: d.nonce });

  const adapters = { webhook: createWebhookAdapter() };
  const r1 = await processIndicatorOutbox(store, adapters, { nowMs, redactSecrets: ['secret-lamp-token'] });
  assert.equal(r1.retried, 1);
  assert.equal(r1.delivered, 0);

  const row = store.get(`SELECT * FROM indicator_outbox LIMIT 1`);
  assert.doesNotMatch(row.last_error, /secret-lamp-token/);

  // Advance to backoff deadline and retry -> delivered.
  nowMs = r1.nextAlarmMs;
  const r2 = await processIndicatorOutbox(store, adapters, { nowMs });
  assert.equal(r2.delivered, 1);
  assert.equal(received.length, 1);
  assert.equal(received[0].auth, 'Bearer secret-lamp-token');
  assert.equal(received[0].body.state, 'yellow');
  assert.equal(received[0].body.target, 'kitchen-flex');
  assert.doesNotMatch(JSON.stringify(received[0].body), /SUPER SECRET BODY/);
  assert.equal(domain.getIndicatorState(b.id).deliveredState, 'yellow');
  store.close();
});

test('Cloudflare Workers + Durable Object SQLite vault end-to-end (fetch, alarm outbox, scheduled encrypted R2 backup)', async () => {
  const mockDo = createMockDoCtx();
  const r2Objects = new Map();
  const journal = [];
  const env = {
    SKILL_DISPLAY_NAME: 'Queue Kindly',
    BACKUP_PASSPHRASE: 'cf-backup-passphrase-1234',
    BACKUP_BUCKET: {
      async put(key, val) {
        r2Objects.set(key, val);
      },
    },
    __indicatorAdapters: {
      mock: {
        async send(job) {
          journal.push({ target: job.target.targetName, state: job.state });
        },
      },
    },
  };

  const vault = new QueueKindlyVault(mockDo.ctx, env);
  env.VAULT = {
    idFromName: () => 'primary-id',
    get: () => vault,
  };

  // Public access to internal backup route MUST be blocked (404).
  const blocked = await workerDefault.fetch(new Request('https://example.org/__internal/backup', { method: 'POST' }), env);
  assert.equal(blocked.status, 404);

  // Readyz reports cloudflare-do store kind.
  const ready = await workerDefault.fetch(new Request('https://example.org/readyz'), env);
  assert.equal(ready.status, 200);
  const readyJson = await ready.json();
  assert.equal(readyJson.store, 'cloudflare-do');

  // Seed household via DO domain, deliver note, run DO alarm() to flush mock lamp transition.
  const domain = createDomain(vault.store);
  const a = domain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const b = domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  domain.addContact(a.id, b.id, 'Bob', { setDefault: true });
  domain.upsertIndicatorTarget(b.id, { adapter: 'mock', targetName: 'hall-flex' });
  domain.saveDraft(a.id, { text: 'Edge HA note', mode: 'web' });
  const d = domain.getDraft(a.id);
  domain.deliverDraft(a.id, { mode: 'web', draftId: d.id, revision: d.revision, nonce: d.nonce });

  await vault.alarm();
  assert.deepEqual(journal, [{ target: 'hall-flex', state: 'yellow' }]);

  // Trigger scheduled() encrypted R2 backup and restore cleanly into local node:sqlite!
  await workerDefault.scheduled({}, env);
  assert.equal(r2Objects.size, 1);
  const [encText] = r2Objects.values();
  assert.doesNotMatch(encText, /Edge HA note/);

  const restored = openSqliteStore(':memory:');
  importSnapshot(restored, decryptSnapshot(JSON.parse(encText), env.BACKUP_PASSPHRASE), { replace: true });
  assert.equal(createDomain(restored).getInbox(b.id)[0].text, 'Edge HA note');
  restored.close();
  mockDo.backing.close();
});
