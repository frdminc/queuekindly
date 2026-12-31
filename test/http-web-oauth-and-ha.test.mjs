import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openSqliteStore } from '../src/core/store-sqlite.mjs';
import { createDomain } from '../src/core/domain.mjs';
import { createFsAudioStore, createMemoryAudioStore } from '../src/core/audio-store.mjs';
import { decryptSnapshot, encryptSnapshot, exportBundle, exportSnapshot, importBundle, importSnapshot, pkceS256 } from '../src/core/crypto-utils.mjs';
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

test('CodeRabbit #1, #5, #6, #7: per-target indicator isolation, stale-retry suppression, partial-delivery compensation, and DO alarm rescheduling', async () => {
  let nowMs = 1_700_000_000_000;
  const mockDo = createMockDoCtx();
  const calls = [];
  let failB = true;
  const adapters = {
    mock: {
      async send(job) {
        calls.push({ target: job.target.targetName, state: job.state, transitionId: job.transitionId });
        if (job.target.targetName === 'lamp-b' && failB) {
          throw new Error('temporary lamp-b error');
        }
      },
    },
  };
  const env = { SKILL_DISPLAY_NAME: 'Queue Kindly', __now: () => nowMs, __indicatorAdapters: adapters };
  const vault = new QueueKindlyVault(mockDo.ctx, env);
  const domain = createDomain(vault.store, { now: () => nowMs });
  const a = domain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const b = domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  domain.addContact(a.id, b.id, 'Bob', { setDefault: true });
  domain.upsertIndicatorTarget(b.id, { adapter: 'mock', targetName: 'lamp-a' });
  domain.upsertIndicatorTarget(b.id, { adapter: 'mock', targetName: 'lamp-b' });
  domain.upsertIndicatorTarget(b.id, { adapter: 'mock', targetName: 'lamp-c' });

  // Deliver note -> yellow transition. lamp-b fails, lamp-a and lamp-c MUST still run!
  domain.saveDraft(a.id, { text: 'First', mode: 'web' });
  const d1 = domain.getDraft(a.id);
  const sent = domain.deliverDraft(a.id, { mode: 'web', draftId: d1.id, revision: d1.revision, nonce: d1.nonce });
  await vault.alarm();
  assert.deepEqual(
    calls.map((c) => c.target),
    ['lamp-a', 'lamp-b', 'lamp-c'],
  );
  assert.equal(domain.getIndicatorState(b.id).deliveredState, 'unknown');
  assert.ok(mockDo.getAlarmAt() !== null && mockDo.getAlarmAt() > nowMs);

  // Retry succeeds ONLY for lamp-b (lamp-a and lamp-c are NOT duplicated).
  calls.length = 0;
  failB = false;
  nowMs = mockDo.getAlarmAt();
  await vault.alarm();
  assert.deepEqual(calls.map((c) => c.target), ['lamp-b']);
  assert.equal(domain.getIndicatorState(b.id).deliveredState, 'yellow');

  // Partial failure followed by reconciling back to 'off' must enqueue a compensating transition.
  calls.length = 0;
  failB = true;
  domain.setSettings(b.id, { focusMode: true }); // desired -> off
  await vault.alarm();
  assert.equal(domain.getIndicatorState(b.id).deliveredState, 'unknown');
  // Manually simulate a stale earlier job pending with 'yellow' while desired is 'off' -> superseded without sending!
  vault.store.run(
    `INSERT INTO indicator_outbox (id, principal_id, desired_state, status, attempts, max_attempts, next_attempt_at, lease_until, created_at)
     VALUES ('stale-yellow', ?, 'yellow', 'pending', 0, 8, ?, 0, ?)`,
    [b.id, nowMs, nowMs],
  );
  // Also insert a future unclaimed pending row for 'off' -> alarm MUST schedule it!
  const futureAt = nowMs + 60_000;
  vault.store.run(
    `INSERT INTO indicator_outbox (id, principal_id, desired_state, status, attempts, max_attempts, next_attempt_at, lease_until, created_at)
     VALUES ('future-off', ?, 'off', 'pending', 0, 8, ?, 0, ?)`,
    [b.id, futureAt, nowMs],
  );
  calls.length = 0;
  await vault.alarm();
  const staleRow = vault.store.get(`SELECT status FROM indicator_outbox WHERE id = 'stale-yellow'`);
  assert.equal(staleRow.status, 'superseded');
  assert.equal(calls.some((c) => c.state === 'yellow'), false);
  assert.ok(mockDo.getAlarmAt() !== null && mockDo.getAlarmAt() <= futureAt);

  // Confirm acking all while target state was unknown enqueues compensating 'off' job.
  domain.setSettings(b.id, { focusMode: false });
  const rec = domain.acknowledgeMessageById(b.id, sent.messageId);
  assert.equal(rec.indicator.enqueued, true);
  mockDo.backing.close();
});

test('CodeRabbit #8: streaming body limit returns 413 without Content-Length', async () => {
  const store = openSqliteStore(':memory:');
  const mockDo = createMockDoCtx();
  const env = { SKILL_DISPLAY_NAME: 'Queue Kindly' };
  const vault = new QueueKindlyVault(mockDo.ctx, env);
  env.VAULT = { idFromName: () => 'p', get: () => vault };
  let chunksProduced = 0;
  const bigStream = new ReadableStream({
    pull(controller) {
      chunksProduced++;
      controller.enqueue(new Uint8Array(32 * 1024));
      if (chunksProduced >= 10) controller.close();
    },
  });
  const req = new Request('https://example.invalid/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: bigStream,
    duplex: 'half',
  });
  const res = await workerDefault.fetch(req, env);
  assert.equal(res.status, 413);
  assert.ok(chunksProduced < 10);
  store.close();
  mockDo.backing.close();
});

test('CodeRabbit #11: exportBundle/importBundle restores voice-memo audio bytes and fails if a blob is missing', async () => {
  const s1 = openSqliteStore(':memory:');
  const a1 = createMemoryAudioStore();
  const d1 = createDomain(s1);
  const alice = d1.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const bob = d1.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  d1.addContact(alice.id, bob.id, 'Bob', { setDefault: true });

  const mp3 = new Uint8Array(48);
  mp3.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], 0);
  mp3[20] = 0xab;
  const key = `audio/${alice.id}/memo-bundle.mp3`;
  await a1.put(key, mp3, { contentType: 'audio/mpeg' });
  d1.saveDraft(alice.id, { kind: 'voice_memo', audioKey: key, audioMime: 'audio/mpeg', mode: 'web' });
  const dr = d1.getDraft(alice.id);
  d1.deliverDraft(alice.id, { mode: 'web', draftId: dr.id, revision: dr.revision, nonce: dr.nonce });

  const encrypted = encryptSnapshot(await exportBundle(s1, a1), 'bundle-passphrase-1234');
  const s2 = openSqliteStore(':memory:');
  const a2 = createMemoryAudioStore();
  const res = await importBundle(s2, a2, decryptSnapshot(encrypted, 'bundle-passphrase-1234'), { replace: true });
  assert.equal(res.restoredAudioCount, 1);
  assert.deepEqual(res.verifiedAudioKeys, [key]);
  const restoredBlob = await a2.get(key);
  assert.equal(restoredBlob.bytes[20], 0xab);

  // Missing blob fails closed on restore verification.
  const brokenSnap = decryptSnapshot(encrypted, 'bundle-passphrase-1234');
  delete brokenSnap.audioBlobs[key];
  const s3 = openSqliteStore(':memory:');
  const a3 = createMemoryAudioStore();
  await assert.rejects(() => importBundle(s3, a3, brokenSnap, { replace: true }), /missing audio blob/);

  s1.close();
  s2.close();
  s3.close();
});

test('CodeRabbit 5112376936: exportBundle/importBundle and CLI fail closed when voice-memo audio references exist without audioDir', async (t) => {
  const dir = tempDir(t);
  const srcDb = path.join(dir, 'src.sqlite');
  const srcAudioDir = path.join(dir, 'src-audio');
  const encPath = path.join(dir, 'bundle.enc.json');
  const destDb = path.join(dir, 'dest.sqlite');
  const destAudioDir = path.join(dir, 'dest-audio');
  const cliPath = path.resolve(process.cwd(), 'src/server/cli.mjs');
  const passEnv = { ...process.env, QK_BACKUP_PASSPHRASE: 'cli-bundle-passphrase-1234' };

  const s1 = openSqliteStore(srcDb);
  const a1 = createFsAudioStore(srcAudioDir);
  const d1 = createDomain(s1);
  const alice = d1.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const bob = d1.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  d1.addContact(alice.id, bob.id, 'Bob', { setDefault: true });
  const mp3 = new Uint8Array(48);
  mp3.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], 0);
  mp3[18] = 0xcd;
  const key = `audio/${alice.id}/cli-memo.mp3`;
  await a1.put(key, mp3, { contentType: 'audio/mpeg' });
  d1.saveDraft(alice.id, { kind: 'voice_memo', audioKey: key, audioMime: 'audio/mpeg', mode: 'web' });
  const dr = d1.getDraft(alice.id);
  d1.deliverDraft(alice.id, { mode: 'web', draftId: dr.id, revision: dr.revision, nonce: dr.nonce });

  // Direct API fails closed when audioStore is null and DB references audio.
  await assert.rejects(() => exportBundle(s1, null), /Audio store required/);
  const fullSnap = await exportBundle(s1, a1);
  const sEmpty = openSqliteStore(':memory:');
  await assert.rejects(() => importBundle(sEmpty, null, fullSnap), /Audio store required/);
  assert.equal(createDomain(sEmpty).getPrincipalByHandle('alice'), null);
  sEmpty.close();
  s1.close();

  // CLI export-encrypted WITHOUT audioDir exits non-zero and writes no bundle file.
  const expBad = spawnSync(process.execPath, [cliPath, 'export-encrypted', srcDb, encPath], { env: passEnv, encoding: 'utf8' });
  assert.notEqual(expBad.status, 0);
  assert.equal(fs.existsSync(encPath), false);

  // CLI export-encrypted WITH audioDir succeeds and embeds the blob.
  const expOk = spawnSync(process.execPath, [cliPath, 'export-encrypted', srcDb, encPath, srcAudioDir], { env: passEnv, encoding: 'utf8' });
  assert.equal(expOk.status, 0);
  assert.equal(JSON.parse(expOk.stdout).audioCount, 1);

  // CLI import-encrypted WITHOUT audioDir exits non-zero without populating destDb.
  const impBad = spawnSync(process.execPath, [cliPath, 'import-encrypted', encPath, destDb], { env: passEnv, encoding: 'utf8' });
  assert.notEqual(impBad.status, 0);

  // CLI import-encrypted WITH audioDir succeeds and restores verified audio bytes on disk.
  const impOk = spawnSync(process.execPath, [cliPath, 'import-encrypted', encPath, destDb, destAudioDir], { env: passEnv, encoding: 'utf8' });
  assert.equal(impOk.status, 0);
  assert.equal(JSON.parse(impOk.stdout).restoredAudioCount, 1);
  const restoredBytes = await createFsAudioStore(destAudioDir).get(key);
  assert.equal(restoredBytes.bytes[18], 0xcd);
});

test('CodeRabbit 5111722105: Cloudflare DO /__admin/op is 404 by default, enforces HTTPS + >=32-char Bearer token, provisions accounts, and restores encrypted bundles', async () => {
  function makeR2() {
    const items = new Map();
    return {
      items,
      async put(key, value, opts) {
        const src = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
        const copy = new Uint8Array(src.byteLength);
        copy.set(src);
        items.set(key, { bytes: copy, httpMetadata: opts?.httpMetadata ?? {} });
      },
      async get(key) {
        const hit = items.get(key);
        if (!hit) return null;
        return {
          httpMetadata: hit.httpMetadata,
          async arrayBuffer() {
            return hit.bytes.buffer.slice(hit.bytes.byteOffset, hit.bytes.byteOffset + hit.bytes.byteLength);
          },
        };
      },
      async delete(key) {
        items.delete(key);
      },
    };
  }

  const mockDo = createMockDoCtx();
  const audioBucket = makeR2();
  const backupPass = 'admin-op-backup-passphrase-1234';
  const adminToken = 'a'.repeat(40);
  const env = {
    SKILL_DISPLAY_NAME: 'Queue Kindly',
    AUDIO_BUCKET: audioBucket,
    BACKUP_PASSPHRASE: backupPass,
  };
  const vault = new QueueKindlyVault(mockDo.ctx, env);
  env.VAULT = { idFromName: () => 'primary', get: () => vault };

  // Unset or too-short ADMIN_TOKEN -> 404 (disabled/invisible by default).
  assert.equal(
    (await workerDefault.fetch(new Request('https://edge.example.invalid/__admin/op', { method: 'POST', body: '{}' }), env)).status,
    404,
  );
  env.ADMIN_TOKEN = 'too-short-token';
  assert.equal(
    (await workerDefault.fetch(new Request('https://edge.example.invalid/__admin/op', { method: 'POST', body: '{}' }), env)).status,
    404,
  );

  // Enable >=32-char token: enforce HTTPS and Bearer equality.
  env.ADMIN_TOKEN = adminToken;
  assert.equal(
    (
      await workerDefault.fetch(
        new Request('http://edge.example.invalid/__admin/op', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
          body: '{}',
        }),
        env,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await workerDefault.fetch(
        new Request('https://edge.example.invalid/__admin/op', {
          method: 'POST',
          headers: { Authorization: 'Bearer wrong-token' },
          body: '{}',
        }),
        env,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await workerDefault.fetch(
        new Request('https://edge.example.invalid/__admin/op', { method: 'POST', body: '{}' }),
        env,
      )
    ).status,
    403,
  );

  const adminPost = (payload) =>
    workerDefault.fetch(
      new Request('https://edge.example.invalid/__admin/op', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      env,
    );

  // Provision account-a and account-b + mutual link_contact.
  const cA = await adminPost({ action: 'create_user', handle: 'account-a', displayName: 'Account A', password: 'account-a-password-123' });
  assert.equal(cA.status, 201);
  const cB = await adminPost({ action: 'create_user', handle: 'account-b', displayName: 'Account B', password: 'account-b-password-123' });
  assert.equal(cB.status, 201);
  const lAB = await adminPost({ action: 'link_contact', ownerHandle: 'account-a', contactHandle: 'account-b', label: 'Account B', setDefault: true });
  assert.equal(lAB.status, 200);
  const lBA = await adminPost({ action: 'link_contact', ownerHandle: 'account-b', contactHandle: 'account-a', label: 'Account A', setDefault: true });
  assert.equal(lBA.status, 200);

  // Both accounts can now sign in via /login.
  for (const [h, pw] of [
    ['account-a', 'account-a-password-123'],
    ['account-b', 'account-b-password-123'],
  ]) {
    const loginRes = await workerDefault.fetch(
      new Request('https://edge.example.invalid/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ handle: h, password: pw, next: '/' }),
      }),
      env,
    );
    assert.equal(loginRes.status, 303);
    assert.match(loginRes.headers.get('set-cookie'), /qk_session=/);
  }

  // Upload memo from account-a, test revoke_alexa, then delete_user cleans up orphaned R2 blob.
  const alice = vault.app.domain.getPrincipalByHandle('account-a');
  const memoKey = `audio/${alice.id}/admin-memo.mp3`;
  const mp3 = new Uint8Array(40);
  mp3.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], 0);
  await audioBucket.put(memoKey, mp3, { httpMetadata: { contentType: 'audio/mpeg' } });
  vault.app.domain.saveDraft(alice.id, { kind: 'voice_memo', audioKey: memoKey, audioMime: 'audio/mpeg', mode: 'web' });
  assert.equal(audioBucket.items.size, 1);

  const revRes = await adminPost({ action: 'revoke_alexa', handle: 'account-a' });
  assert.equal(revRes.status, 200);
  const delRes = await adminPost({ action: 'delete_user', handle: 'account-a' });
  assert.equal(delRes.status, 200);
  const delJson = await delRes.json();
  assert.equal(delJson.deleted, true);
  assert.deepEqual(delJson.cleanup.deleted, [memoKey]);
  assert.equal(audioBucket.items.size, 0);

  // Restore an encrypted snapshot bundle + audio blob into a brand-new DO.
  const srcStore = openSqliteStore(':memory:');
  const srcAudio = createMemoryAudioStore();
  const srcDomain = createDomain(srcStore);
  const sa = srcDomain.createPrincipal({ handle: 'restored-a', displayName: 'Restored A', password: 'restored-password-123' });
  const sb = srcDomain.createPrincipal({ handle: 'restored-b', displayName: 'Restored B', password: 'restored-password-123' });
  srcDomain.addContact(sa.id, sb.id, 'Restored B', { setDefault: true });
  const rKey = `audio/${sa.id}/restored.mp3`;
  await srcAudio.put(rKey, mp3, { contentType: 'audio/mpeg' });
  srcDomain.saveDraft(sa.id, { kind: 'voice_memo', audioKey: rKey, audioMime: 'audio/mpeg', mode: 'web' });
  const sdr = srcDomain.getDraft(sa.id);
  srcDomain.deliverDraft(sa.id, { mode: 'web', draftId: sdr.id, revision: sdr.revision, nonce: sdr.nonce });
  const envelope = encryptSnapshot(await exportBundle(srcStore, srcAudio), backupPass);
  srcStore.close();

  const impRes = await adminPost({ action: 'import_encrypted', envelope, replace: true });
  assert.equal(impRes.status, 200);
  const impJson = await impRes.json();
  assert.equal(impJson.restoredAudioCount, 1);
  assert.deepEqual(impJson.verifiedAudioKeys, [rKey]);
  assert.ok(await audioBucket.get(rKey));
  assert.equal(vault.app.domain.getInbox(sb.id).length, 1);

  // Removing ADMIN_TOKEN immediately disables /__admin/op back to 404.
  delete env.ADMIN_TOKEN;
  assert.equal(
    (
      await workerDefault.fetch(
        new Request('https://edge.example.invalid/__admin/op', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
          body: '{}',
        }),
        env,
      )
    ).status,
    404,
  );
  mockDo.backing.close();
});

test('Web CSP inline-style removal, defaultRecipientId, /api/alexa/revoke, indicator target sync, DO admin & CLI redaction', async (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, 'qk.sqlite');
  const nowMs = Date.now();
  const pki = createTestAskPki({ nowMs });
  const skillId = 'amzn1.ask.skill.parity-test';
  const redirectUri = 'https://layla.amazon.com/api/skill/link/PARITY';
  const oauthClient = { clientId: 'alexa-parity', clientSecret: 'test-oauth-client-secret', redirectUris: [redirectUri] };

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
    logFn: () => {},
  });
  const alice = srv.domain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const bob = srv.domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  srv.domain.addContact(alice.id, bob.id, 'Bob', { setDefault: true });

  const addr = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } catch {}
  });
  const base = `http://127.0.0.1:${addr.port}`;

  // Zero inline style="..." attributes on public and authenticated HTML pages (style-src 'self').
  for (const p of ['/login', '/privacy', '/terms']) {
    const html = await (await fetch(`${base}${p}`)).text();
    assert.doesNotMatch(html, /\sstyle="/i, `Found inline style on ${p}`);
  }
  const loginRes = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ handle: 'alice', password: 'alice-password-123', next: '/' }),
  });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const homeHtml = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
  assert.doesNotMatch(homeHtml, /\sstyle="/i, 'Found inline style on /');
  assert.match(homeHtml, /id="default-recipient"/);
  assert.match(homeHtml, /id="revoke-alexa-btn"/);
  const oauthHtml = await (
    await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(oauthClient.clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=s1`,
      { headers: { Cookie: cookie } },
    )
  ).text();
  assert.doesNotMatch(oauthHtml, /\sstyle="/i, 'Found inline style on /oauth/authorize');
  const csrf = homeHtml.match(/meta name="csrf-token" content="([^"]+)"/)[1];

  // Settings API updates and clears defaultRecipientId.
  const clr = await fetch(`${base}/api/settings`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultRecipientId: null }),
  });
  assert.equal(clr.status, 200);
  assert.equal((await clr.json()).principal.defaultRecipientId, null);
  const setBack = await fetch(`${base}/api/settings`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultRecipientId: bob.id }),
  });
  assert.equal(setBack.status, 200);
  assert.equal((await setBack.json()).principal.defaultRecipientId, bob.id);

  // /api/alexa/revoke enforces CSRF and immediately invalidates OAuth token on /alexa.
  const code = srv.domain.createOAuthCode({ principalId: alice.id, clientId: oauthClient.clientId, redirectUri });
  const { access_token: tok } = srv.domain.exchangeOAuthCode({ code, clientId: oauthClient.clientId, redirectUri });
  srv.domain.bindAlexaUser('amzn1.ask.account.ALICE', alice.id);

  const noCsrfRev = await fetch(`${base}/api/alexa/revoke`, { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(noCsrfRev.status, 403);

  const revRes = await fetch(`${base}/api/alexa/revoke`, {
    method: 'POST',
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf },
  });
  assert.equal(revRes.status, 200);
  const revJson = await revRes.json();
  assert.equal(revJson.ok, true);
  assert.equal(revJson.revokedTokens >= 1, true);
  assert.equal(revJson.revokedLinks, 1);

  const askBody = JSON.stringify({
    version: '1.0',
    session: { sessionId: 's-rev', application: { applicationId: skillId }, user: { userId: 'amzn1.ask.account.ALICE', accessToken: tok } },
    context: { System: { application: { applicationId: skillId }, user: { userId: 'amzn1.ask.account.ALICE', accessToken: tok } } },
    request: { type: 'LaunchRequest', requestId: 'r-rev', timestamp: new Date(nowMs).toISOString() },
  });
  const askRes = await fetch(`${base}/alexa`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      SignatureCertChainUrl: 'https://s3.amazonaws.com/echo.api/echo-api-cert-parity.pem',
      'Signature-256': pki.signBody(askBody),
    },
    body: askBody,
  });
  assert.equal(askRes.status, 200);
  assert.equal((await askRes.json()).response.card?.type, 'LinkAccount');

  // upsertIndicatorTarget validates targetName/config and immediately enqueues sync outbox when unread exists.
  assert.throws(() => srv.domain.upsertIndicatorTarget(bob.id, { adapter: 'mock', targetName: 'bad\nname' }), /Target name/);
  assert.throws(() => srv.domain.upsertIndicatorTarget(bob.id, { adapter: 'mock', targetName: 'ok', config: /** @type {any} */ ([]) }), /plain object/);
  srv.domain.saveDraft(alice.id, { text: 'Waiting before lamp attached', mode: 'web' });
  const dr = srv.domain.getDraft(alice.id);
  srv.domain.deliverDraft(alice.id, { mode: 'web', draftId: dr.id, revision: dr.revision, nonce: dr.nonce });
  const mockTargetId = srv.domain.upsertIndicatorTarget(bob.id, { adapter: 'mock', targetName: 'kitchen-flex' });
  assert.equal(srv.domain.getIndicatorState(bob.id).deliveredState, 'unknown');
  const tState = srv.store.get(`SELECT delivered_state FROM indicator_target_state WHERE target_id = ?`, [mockTargetId]);
  assert.equal(tState.delivered_state, 'unknown');
  const pendingOutbox = srv.store.get(
    `SELECT desired_state, status FROM indicator_outbox WHERE principal_id = ? AND status = 'pending' LIMIT 1`,
    [bob.id],
  );
  assert.equal(pendingOutbox.desired_state, 'yellow');

  // DO /__admin/op upsert_indicator_target + redacted list_indicator_targets schedules alarm.
  const mockDo = createMockDoCtx();
  const adminToken = 'b'.repeat(40);
  const env = { SKILL_DISPLAY_NAME: 'Queue Kindly', ADMIN_TOKEN: adminToken };
  const vault = new QueueKindlyVault(mockDo.ctx, env);
  env.VAULT = { idFromName: () => 'primary', get: () => vault };
  const adminCall = (payload) =>
    workerDefault.fetch(
      new Request('https://edge.example.invalid/__admin/op', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      env,
    );
  await adminCall({ action: 'create_user', handle: 'sender', displayName: 'Sender', password: 'sender-password-123' });
  await adminCall({ action: 'create_user', handle: 'lampuser', displayName: 'Lamp User', password: 'lamp-password-123' });
  await adminCall({ action: 'link_contact', ownerHandle: 'sender', contactHandle: 'lampuser', label: 'Lamp', setDefault: true });
  const sRow = vault.app.domain.getPrincipalByHandle('sender');
  vault.app.domain.saveDraft(sRow.id, { text: 'Unread for lamp', mode: 'web' });
  const sDraft = vault.app.domain.getDraft(sRow.id);
  vault.app.domain.deliverDraft(sRow.id, { mode: 'web', draftId: sDraft.id, revision: sDraft.revision, nonce: sDraft.nonce });

  const secretTok = 'vm-super-secret-token-value';
  const upRes = await adminCall({
    action: 'upsert_indicator_target',
    handle: 'lampuser',
    adapter: 'voicemonkey',
    targetName: 'den-lamp',
    config: { token: secretTok, triggers: { off: 't-off', yellow: 't-yel', urgent: 't-urg' } },
  });
  assert.equal(upRes.status, 200);
  const upText = await upRes.text();
  assert.doesNotMatch(upText, new RegExp(secretTok));
  assert.ok(mockDo.getAlarmAt() !== null);

  const lsRes = await adminCall({ action: 'list_indicator_targets', handle: 'lampuser' });
  assert.equal(lsRes.status, 200);
  const lsText = await lsRes.text();
  assert.doesNotMatch(lsText, new RegExp(secretTok));
  assert.equal(JSON.parse(lsText).targets[0].config.token, '[REDACTED]');
  mockDo.backing.close();

  // CLI set-indicator (token via QK_INDICATOR_TOKEN env var, never argv) + redacted list-indicators.
  const cliPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/server/cli.mjs');
  const { execFileSync } = await import('node:child_process');
  const cliSecret = 'cli-webhook-secret-99999';
  const setOut = execFileSync(
    process.execPath,
    [cliPath, 'set-indicator', dbPath, 'bob', 'webhook', 'hall-flex', JSON.stringify({ url: 'https://hook.example.invalid/qk' })],
    { encoding: 'utf8', env: { ...process.env, QK_INDICATOR_TOKEN: cliSecret } },
  );
  assert.doesNotMatch(setOut, new RegExp(cliSecret));
  assert.equal(JSON.parse(setOut).ok, true);

  const listOut = execFileSync(process.execPath, [cliPath, 'list-indicators', dbPath, 'bob'], { encoding: 'utf8' });
  assert.doesNotMatch(listOut, new RegExp(cliSecret));
  const cliTargets = JSON.parse(listOut).targets;
  const hall = cliTargets.find((x) => x.targetName === 'hall-flex');
  assert.equal(hall.config.authToken, '[REDACTED]');
});
