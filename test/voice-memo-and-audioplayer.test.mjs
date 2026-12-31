import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAudioKey,
  createFsAudioStore,
  detectAudioFormat,
  MAX_AUDIO_BYTES,
  validateAudioKey,
} from '../src/core/audio-store.mjs';
import { openSqliteStore } from '../src/core/store-sqlite.mjs';
import { createDomain } from '../src/core/domain.mjs';
import { createNodeServer } from '../src/server/node-server.mjs';
import workerDefault, { QueueKindlyVault } from '../src/cloudflare/worker.mjs';
import { createTestAskPki } from './helpers/x509-test-ca.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-voice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeMp3Bytes(size = 64) {
  const b = new Uint8Array(size);
  b.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], 0); // ID3v2.3
  for (let i = 10; i < size; i++) b[i] = i & 0xff;
  return b;
}

function makeRawMpegBytes(size = 32) {
  const b = new Uint8Array(size);
  b.set([0xff, 0xfb, 0x90, 0x64], 0); // MPEG1 Layer3 valid frame sync
  return b;
}

function makeM4aBytes(size = 32) {
  const b = new Uint8Array(size);
  b.set([0x00, 0x00, 0x00, 0x18], 0);
  b.set(Buffer.from('ftypM4A ', 'ascii'), 4);
  return b;
}

function makeWebmBytes(size = 32) {
  const b = new Uint8Array(size);
  b.set([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81], 0);
  return b;
}

function makeOggBytes(size = 32) {
  const b = new Uint8Array(size);
  b.set(Buffer.from('OggS', 'ascii'), 0);
  return b;
}

function makeWavBytes(size = 32) {
  const b = new Uint8Array(size);
  b.set(Buffer.from('RIFF', 'ascii'), 0);
  b.set(Buffer.from('WAVE', 'ascii'), 8);
  return b;
}

function createMockDoCtx() {
  const backing = openSqliteStore(':memory:');
  return {
    backing,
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
        async setAlarm() {},
      },
    },
  };
}

function createMockR2Bucket() {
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

async function loginAndCsrf(base, handle, password) {
  const res = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ handle, password, next: '/' }),
  });
  assert.equal(res.status, 303);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const html = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
  const csrf = html.match(/meta name="csrf-token" content="([^"]+)"/)[1];
  return { cookie, csrf };
}

function signAskPost(base, pki, skillId, nowMs, payload) {
  const raw = JSON.stringify(payload);
  return fetch(`${base}/alexa`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      SignatureCertChainUrl: 'https://s3.amazonaws.com/echo.api/cert-test.pem',
      'Signature-256': pki.signBody(raw),
    },
    body: raw,
  });
}

test('Audio magic-byte detection, validation, and cross-user audioKey isolation', () => {
  assert.deepEqual(detectAudioFormat(makeMp3Bytes()), { mime: 'audio/mpeg', ext: 'mp3', echoPlayable: true });
  assert.deepEqual(detectAudioFormat(makeRawMpegBytes()), { mime: 'audio/mpeg', ext: 'mp3', echoPlayable: true });
  assert.deepEqual(detectAudioFormat(makeM4aBytes()), { mime: 'audio/mp4', ext: 'm4a', echoPlayable: true });
  assert.deepEqual(detectAudioFormat(makeWebmBytes()), { mime: 'audio/webm', ext: 'webm', echoPlayable: false });
  assert.deepEqual(detectAudioFormat(makeOggBytes()), { mime: 'audio/ogg', ext: 'ogg', echoPlayable: false });
  assert.deepEqual(detectAudioFormat(makeWavBytes()), { mime: 'audio/wav', ext: 'wav', echoPlayable: false });

  assert.equal(detectAudioFormat(Buffer.from('<html>not audio</html>')), null);
  assert.equal(detectAudioFormat(Buffer.from('plain text note')), null);
  assert.equal(detectAudioFormat(new Uint8Array(8)), null);
  assert.equal(detectAudioFormat(new Uint8Array(MAX_AUDIO_BYTES + 1)), null);

  assert.equal(validateAudioKey('audio/alice/blob-1.mp3'), true);
  assert.equal(validateAudioKey('audio/../bob/blob-1.mp3'), false);
  assert.equal(validateAudioKey('audio/alice/blob-1.exe'), false);

  const store = openSqliteStore(':memory:');
  const domain = createDomain(store);
  const alice = domain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const bob = domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  domain.addContact(alice.id, bob.id, 'Bob', { setDefault: true });

  // Bob's audio key MUST NOT be attachable to Alice's draft.
  const bobKey = buildAudioKey(bob.id, 'blob-1', 'mp3');
  assert.throws(
    () =>
      domain.saveDraft(alice.id, {
        kind: 'voice_memo',
        audioKey: bobKey,
        audioMime: 'audio/mpeg',
        mode: 'web',
      }),
    /not owned by sender/,
  );
  store.close();
});

test('Node HTTP + FsAudioStore voice-memo lifecycle, AudioPlayer streaming, Range, security, cleanup, and pruning', async (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, 'qk.sqlite');
  const audioDir = path.join(dir, 'audio');
  let nowMs = 1_700_000_000_000;
  const pki = createTestAskPki({ nowMs });
  const skillId = 'amzn1.ask.skill.voice-test';
  const audioSigningSecret = 'test-audio-hmac-signing-secret-123456';

  const srv = createNodeServer({
    dbPath,
    audioDir,
    audioSigningSecret,
    publicOrigin: 'https://staging.example.invalid',
    host: '127.0.0.1',
    port: 0,
    displayName: 'Queue Kindly',
    allowedSkillIds: [skillId],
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
  const carol = srv.domain.createPrincipal({ handle: 'carol', displayName: 'Carol', password: 'carol-password-123' });
  srv.domain.addContact(alice.id, bob.id, 'Bob', { setDefault: true });
  srv.domain.addContact(bob.id, alice.id, 'Alice', { setDefault: true });

  const client = { clientId: 'alexa-test', redirectUri: 'https://layla.amazon.com/api/skill/link/TEST' };
  const tokA = srv.domain.exchangeOAuthCode({ code: srv.domain.createOAuthCode({ principalId: alice.id, ...client }), ...client }).access_token;
  const tokB = srv.domain.exchangeOAuthCode({ code: srv.domain.createOAuthCode({ principalId: bob.id, ...client }), ...client }).access_token;

  const addr = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } catch {}
  });
  const base = `http://127.0.0.1:${addr.port}`;

  const aliceWeb = await loginAndCsrf(base, 'alice', 'alice-password-123');
  const bobWeb = await loginAndCsrf(base, 'bob', 'bob-password-123');
  const carolWeb = await loginAndCsrf(base, 'carol', 'carol-password-123');

  // /privacy and /terms return 200 with strict CSP and AGPL link.
  for (const page of ['/privacy', '/terms']) {
    const pRes = await fetch(`${base}${page}`);
    assert.equal(pRes.status, 200);
    assert.match(pRes.headers.get('content-security-policy'), /media-src 'self' blob:/);
    assert.match(await pRes.text(), /AGPL-3\.0-or-later/);
  }

  // Missing CSRF -> 403; spoofed payload -> 415; oversize -> 413.
  const noCsrf = await fetch(`${base}/api/drafts/voice-memo`, {
    method: 'POST',
    headers: { Cookie: aliceWeb.cookie },
    body: makeMp3Bytes(),
  });
  assert.equal(noCsrf.status, 403);

  const spoofed = await fetch(`${base}/api/drafts/voice-memo`, {
    method: 'POST',
    headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'audio/mpeg' },
    body: Buffer.from('<html>not really mp3</html>'),
  });
  assert.equal(spoofed.status, 415);

  const tooBig = await fetch(`${base}/api/drafts/voice-memo`, {
    method: 'POST',
    headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'audio/mpeg' },
    body: new Uint8Array(MAX_AUDIO_BYTES + 10),
  });
  assert.equal(tooBig.status, 413);

  // First upload (WebM) then overwrite with MP3 -> old WebM blob MUST be deleted cleanly!
  const up1 = await fetch(`${base}/api/drafts/voice-memo`, {
    method: 'POST',
    headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'application/octet-stream' },
    body: makeWebmBytes(48),
  });
  assert.equal(up1.status, 200);
  const up1Json = await up1.json();
  assert.equal(up1Json.echoPlayable, false);
  const oldKey = up1Json.draft.audioKey;

  const mp3Bytes = makeMp3Bytes(100);
  const up2 = await fetch(`${base}/api/drafts/voice-memo`, {
    method: 'POST',
    headers: {
      Cookie: aliceWeb.cookie,
      'X-CSRF-Token': aliceWeb.csrf,
      'Content-Type': 'application/octet-stream',
      'X-QK-Duration-Ms': '4200',
      'X-QK-Caption': encodeURIComponent('Dinner at six'),
    },
    body: mp3Bytes,
  });
  assert.equal(up2.status, 200);
  const up2Json = await up2.json();
  assert.equal(up2Json.echoPlayable, true);
  assert.equal(await srv.audioStore.get(oldKey), null);
  assert.equal(srv.domain.getInbox(bob.id).length, 0);

  // Cancel test using a separate M4A upload? Wait — verify draft preview & /api/state nonce first!
  const prevFull = await fetch(`${base}/api/drafts/audio`, { headers: { Cookie: aliceWeb.cookie } });
  assert.equal(prevFull.status, 200);
  assert.equal(prevFull.headers.get('content-type'), 'audio/mpeg');
  assert.equal(new Uint8Array(await prevFull.arrayBuffer()).byteLength, 100);

  const prevRange = await fetch(`${base}/api/drafts/audio`, {
    headers: { Cookie: aliceWeb.cookie, Range: 'bytes=10-29' },
  });
  assert.equal(prevRange.status, 206);
  assert.equal(prevRange.headers.get('content-range'), 'bytes 10-29/100');
  assert.equal(new Uint8Array(await prevRange.arrayBuffer()).byteLength, 20);

  // /api/state MUST return draft.nonce so web Deliver works cleanly!
  const stateRes = await fetch(`${base}/api/state`, { headers: { Cookie: aliceWeb.cookie } });
  const stateJson = await stateRes.json();
  assert.ok(stateJson.draft.nonce);
  assert.equal(stateJson.draft.kind, 'voice_memo');
  assert.equal(stateJson.draft.echoPlayable, true);

  // Deliver voice memo -> queues message & sets Bob's indicator to yellow.
  const delRes = await fetch(`${base}/api/drafts/deliver`, {
    method: 'POST',
    headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      draftId: stateJson.draft.id,
      revision: stateJson.draft.revision,
      nonce: stateJson.draft.nonce,
    }),
  });
  const delJson = await delRes.json();
  assert.equal(delJson.status, 'sent');
  assert.equal(delJson.kind, 'voice_memo');
  assert.equal(srv.domain.getIndicatorState(bob.id).desiredState, 'yellow');
  const memoId = delJson.messageId;
  const memoKey = srv.domain.getRecipientMessageById(memoId).audioKey;

  // Recipient web playback (200 + 206) NEVER acknowledges; Carol gets 404.
  const bobAudio = await fetch(`${base}/api/messages/${memoId}/audio`, { headers: { Cookie: bobWeb.cookie } });
  assert.equal(bobAudio.status, 200);
  assert.equal(new Uint8Array(await bobAudio.arrayBuffer()).byteLength, 100);
  assert.equal(srv.domain.getInbox(bob.id).length, 1);

  const carolAudio = await fetch(`${base}/api/messages/${memoId}/audio`, { headers: { Cookie: carolWeb.cookie } });
  assert.equal(carolAudio.status, 404);

  // Signed /alexa ListenIntent with AudioPlayer OFF -> concise fallback pointing to web inbox, no AudioPlayer.Play.
  const makeAsk = (token, req, opts = {}) => ({
    version: '1.0',
    ...(opts.noSession
      ? {}
      : { session: { sessionId: 'sess-v', application: { applicationId: skillId }, user: { userId: 'u', accessToken: token } } }),
    context: {
      System: {
        application: { applicationId: skillId },
        user: { userId: 'u', accessToken: token },
        device: { supportedInterfaces: opts.interfaces ?? {} },
      },
      ...(opts.audioPlayer ? { AudioPlayer: opts.audioPlayer } : {}),
    },
    request: { timestamp: new Date(nowMs).toISOString(), ...req },
  });

  const listenNoAp = await (
    await signAskPost(
      base,
      pki,
      skillId,
      nowMs,
      makeAsk(tokB, { type: 'IntentRequest', requestId: 'r-no-ap', intent: { name: 'ListenIntent', slots: {} } }),
    )
  ).json();
  assert.equal(listenNoAp.response.directives, undefined);
  assert.match(listenNoAp.response.outputSpeech.ssml, /Open web inbox to hear audio/);
  assert.doesNotMatch(listenNoAp.response.outputSpeech.ssml, /<audio/);

  // Signed /alexa ListenIntent with AudioPlayer ON -> AudioPlayer.Play with https:// HMAC URL (never SSML <audio>!).
  const listenAp = await (
    await signAskPost(
      base,
      pki,
      skillId,
      nowMs,
      makeAsk(
        tokB,
        { type: 'IntentRequest', requestId: 'r-ap', intent: { name: 'ListenIntent', slots: {} } },
        { interfaces: { AudioPlayer: {} } },
      ),
    )
  ).json();
  assert.equal(listenAp.response.shouldEndSession, true);
  assert.doesNotMatch(listenAp.response.outputSpeech.ssml, /<audio/);
  const playDir = listenAp.response.directives[0];
  assert.equal(playDir.type, 'AudioPlayer.Play');
  assert.equal(playDir.audioItem.stream.token, `qk-msg:${memoId}`);
  const signedUrl = new URL(playDir.audioItem.stream.url);
  assert.equal(signedUrl.origin, 'https://staging.example.invalid');

  // Verify /media/audio/:id accepts valid signature (200 + 206) and rejects tamper / expiry (403).
  const mediaOk = await fetch(`${base}${signedUrl.pathname}${signedUrl.search}`);
  assert.equal(mediaOk.status, 200);
  const mediaRange = await fetch(`${base}${signedUrl.pathname}${signedUrl.search}`, {
    headers: { Range: 'bytes=0-15' },
  });
  assert.equal(mediaRange.status, 206);
  assert.equal(mediaRange.headers.get('content-range'), 'bytes 0-15/100');
  const mediaTamper = await fetch(`${base}${signedUrl.pathname}${signedUrl.search}x`);
  assert.equal(mediaTamper.status, 403);
  const mediaBadRange = await fetch(`${base}${signedUrl.pathname}${signedUrl.search}`, {
    headers: { Range: 'bytes=500-600' },
  });
  assert.equal(mediaBadRange.status, 416);

  // AudioPlayer.PlaybackFinished returns {} and NEVER auto-acknowledges!
  const finished = await (
    await signAskPost(
      base,
      pki,
      skillId,
      nowMs,
      makeAsk(
        tokB,
        { type: 'AudioPlayer.PlaybackFinished', requestId: 'r-fin', token: `qk-msg:${memoId}` },
        { noSession: true, interfaces: { AudioPlayer: {} } },
      ),
    )
  ).json();
  assert.deepEqual(finished, { version: '1.0', response: {} });
  assert.equal(srv.domain.getInbox(bob.id).length, 1);

  // AMAZON.PauseIntent -> AudioPlayer.Stop; AMAZON.ResumeIntent -> resumes with offset; Alice cannot replay Bob's token!
  const pause = await (
    await signAskPost(
      base,
      pki,
      skillId,
      nowMs,
      makeAsk(
        tokB,
        { type: 'IntentRequest', requestId: 'r-pause', intent: { name: 'AMAZON.PauseIntent', slots: {} } },
        { interfaces: { AudioPlayer: {} } },
      ),
    )
  ).json();
  assert.equal(pause.response.directives[0].type, 'AudioPlayer.Stop');
  assert.equal(pause.response.shouldEndSession, true);

  const resume = await (
    await signAskPost(
      base,
      pki,
      skillId,
      nowMs,
      makeAsk(
        tokB,
        { type: 'IntentRequest', requestId: 'r-res-b', intent: { name: 'AMAZON.ResumeIntent', slots: {} } },
        { interfaces: { AudioPlayer: {} }, audioPlayer: { token: `qk-msg:${memoId}`, offsetInMilliseconds: 3456 } },
      ),
    )
  ).json();
  assert.equal(resume.response.directives[0].type, 'AudioPlayer.Play');
  assert.equal(resume.response.directives[0].audioItem.stream.offsetInMilliseconds, 3456);

  const crossResume = await (
    await signAskPost(
      base,
      pki,
      skillId,
      nowMs,
      makeAsk(
        tokA,
        { type: 'IntentRequest', requestId: 'r-res-a', intent: { name: 'AMAZON.ResumeIntent', slots: {} } },
        { interfaces: { AudioPlayer: {} }, audioPlayer: { token: `qk-msg:${memoId}`, offsetInMilliseconds: 1000 } },
      ),
    )
  ).json();
  assert.equal(crossResume.response.directives, undefined);
  assert.match(crossResume.response.outputSpeech.ssml, /No voice memo to resume/);

  // PlaybackController.PauseCommandIssued & PlayCommandIssued return directive-only responses (no outputSpeech/shouldEndSession).
  const pcPause = await (
    await signAskPost(
      base,
      pki,
      skillId,
      nowMs,
      makeAsk(
        tokB,
        { type: 'PlaybackController.PauseCommandIssued', requestId: 'r-pc-p' },
        { noSession: true, interfaces: { AudioPlayer: {} } },
      ),
    )
  ).json();
  assert.equal(pcPause.response.outputSpeech, undefined);
  assert.equal(pcPause.response.shouldEndSession, undefined);
  assert.equal(pcPause.response.directives[0].type, 'AudioPlayer.Stop');

  const pcPlay = await (
    await signAskPost(
      base,
      pki,
      skillId,
      nowMs,
      makeAsk(
        tokB,
        { type: 'PlaybackController.PlayCommandIssued', requestId: 'r-pc-play' },
        { noSession: true, interfaces: { AudioPlayer: {} }, audioPlayer: { token: `qk-msg:${memoId}`, offsetInMilliseconds: 500 } },
      ),
    )
  ).json();
  assert.equal(pcPlay.response.outputSpeech, undefined);
  assert.equal(pcPlay.response.shouldEndSession, undefined);
  assert.equal(pcPlay.response.directives[0].audioItem.stream.offsetInMilliseconds, 500);

  // Expiry check on previously signed URL (advance 301 seconds -> 403).
  nowMs += 301_000;
  const expiredRes = await fetch(`${base}${signedUrl.pathname}${signedUrl.search}`);
  assert.equal(expiredRes.status, 403);

  // Cancel cleans up draft audio blob immediately.
  const upCancel = await (
    await fetch(`${base}/api/drafts/voice-memo`, {
      method: 'POST',
      headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'application/octet-stream' },
      body: makeM4aBytes(40),
    })
  ).json();
  const cancelKey = upCancel.draft.audioKey;
  assert.ok(await srv.audioStore.get(cancelKey));
  await fetch(`${base}/api/drafts/cancel`, {
    method: 'POST',
    headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf },
  });
  assert.equal(await srv.audioStore.get(cancelKey), null);

  // Send a second WebM voice memo to Bob; confirm Echo NEVER emits AudioPlayer.Play for WebM.
  const webmUp = await (
    await fetch(`${base}/api/drafts/voice-memo`, {
      method: 'POST',
      headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'application/octet-stream' },
      body: makeWebmBytes(48),
    })
  ).json();
  const webmDel = await (
    await fetch(`${base}/api/drafts/deliver`, {
      method: 'POST',
      headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftId: webmUp.draft.id, revision: webmUp.draft.revision, nonce: webmUp.draft.nonce }),
    })
  ).json();
  const webmKey = srv.domain.getRecipientMessageById(webmDel.messageId).audioKey;

  // Ack ONLY the first MP3 memo, then advance 100 days and prune:
  // MP3 memo key returned & deleted; unread WebM memo MUST survive!
  srv.domain.acknowledgeMessageById(bob.id, memoId);
  const webmListen = await (
    await signAskPost(
      base,
      pki,
      skillId,
      nowMs,
      makeAsk(
        tokB,
        { type: 'IntentRequest', requestId: 'r-webm', intent: { name: 'ListenIntent', slots: {} } },
        { interfaces: { AudioPlayer: {} } },
      ),
    )
  ).json();
  assert.equal(webmListen.response.directives, undefined);
  assert.match(webmListen.response.outputSpeech.ssml, /Open web inbox to hear audio/);

  nowMs += 100 * 86_400_000;
  const pruned = srv.domain.pruneExpired();
  assert.deepEqual(pruned.prunedAudioKeys, [memoKey]);
  for (const k of pruned.prunedAudioKeys) await srv.audioStore.delete(k);
  assert.equal(await srv.audioStore.get(memoKey), null);
  assert.ok(await srv.audioStore.get(webmKey));
});

test('Cloudflare Worker + DO + mock R2 AUDIO_BUCKET end-to-end voice-memo upload, AudioPlayer.Play, Range, and scheduled prune', async () => {
  let nowMs = 1_700_000_000_000;
  const pki = createTestAskPki({ nowMs });
  const skillId = 'amzn1.ask.skill.cf-voice';
  const mockDo = createMockDoCtx();
  const backupBucket = createMockR2Bucket();
  const audioBucket = createMockR2Bucket();
  const env = {
    SKILL_DISPLAY_NAME: 'Queue Kindly',
    ASK_SKILL_IDS: skillId,
    AUDIO_SIGNING_SECRET: 'cf-audio-hmac-secret-1234567890',
    PUBLIC_ORIGIN: 'https://edge.example.invalid',
    BACKUP_PASSPHRASE: 'cf-backup-passphrase-1234',
    BACKUP_BUCKET: backupBucket,
    AUDIO_BUCKET: audioBucket,
    __now: () => nowMs,
    __askVerifierOpts: {
      fetchCertChain: async () => pki.validChainPem,
      rootCerts: [pki.rootPem],
    },
  };

  const vault = new QueueKindlyVault(mockDo.ctx, env);
  env.VAULT = { idFromName: () => 'primary-id', get: () => vault };

  const domain = createDomain(vault.store, { now: () => nowMs });
  const alice = domain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const bob = domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  domain.addContact(alice.id, bob.id, 'Bob', { setDefault: true });
  const client = { clientId: 'alexa-test', redirectUri: 'https://layla.amazon.com/api/skill/link/TEST' };
  const tokB = domain.exchangeOAuthCode({ code: domain.createOAuthCode({ principalId: bob.id, ...client }), ...client }).access_token;
  const sessA = domain.createWebSession(alice.id);

  // Upload MP3 draft via Worker fetch.
  const upRes = await workerDefault.fetch(
    new Request('https://edge.example.invalid/api/drafts/voice-memo', {
      method: 'POST',
      headers: {
        Cookie: `qk_session=${sessA.token}`,
        'X-CSRF-Token': sessA.csrfToken,
        'Content-Type': 'application/octet-stream',
      },
      body: makeMp3Bytes(80),
    }),
    env,
  );
  assert.equal(upRes.status, 200);
  const { draft } = await upRes.json();
  const memoKey = draft.audioKey;
  assert.equal(audioBucket.items.size, 1);

  const delRes = await workerDefault.fetch(
    new Request('https://edge.example.invalid/api/drafts/deliver', {
      method: 'POST',
      headers: {
        Cookie: `qk_session=${sessA.token}`,
        'X-CSRF-Token': sessA.csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ draftId: draft.id, revision: draft.revision, nonce: draft.nonce }),
    }),
    env,
  );
  const { messageId } = await delRes.json();

  // Signed /alexa ListenIntent emits AudioPlayer.Play pointing to Worker /media/audio/:id.
  const askRaw = JSON.stringify({
    version: '1.0',
    session: { sessionId: 'cf-s', application: { applicationId: skillId }, user: { userId: 'uB', accessToken: tokB } },
    context: {
      System: {
        application: { applicationId: skillId },
        user: { userId: 'uB', accessToken: tokB },
        device: { supportedInterfaces: { AudioPlayer: {} } },
      },
    },
    request: { type: 'IntentRequest', requestId: 'cf-r1', timestamp: new Date(nowMs).toISOString(), intent: { name: 'ListenIntent', slots: {} } },
  });
  const askRes = await workerDefault.fetch(
    new Request('https://edge.example.invalid/alexa', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        SignatureCertChainUrl: 'https://s3.amazonaws.com/echo.api/cert-test.pem',
        'Signature-256': pki.signBody(askRaw),
      },
      body: askRaw,
    }),
    env,
  );
  const playUrl = (await askRes.json()).response.directives[0].audioItem.stream.url;
  const mediaRes = await workerDefault.fetch(new Request(playUrl, { headers: { Range: 'bytes=0-9' } }), env);
  assert.equal(mediaRes.status, 206);
  assert.equal(mediaRes.headers.get('content-range'), 'bytes 0-9/80');

  // Unread memo survives scheduled() prune; after ack + 100d, scheduled() removes R2 blob!
  nowMs += 100 * 86_400_000;
  await workerDefault.scheduled({}, env);
  assert.ok(audioBucket.items.has(memoKey));

  domain.acknowledgeMessageById(bob.id, messageId);
  nowMs += 100 * 86_400_000;
  await workerDefault.scheduled({}, env);
  assert.equal(audioBucket.items.has(memoKey), false);
  assert.equal(backupBucket.items.size, 2);
  mockDo.backing.close();
});

test('Both ASK interaction models parse validly with expected intent counts', () => {
  const baseModel = JSON.parse(fs.readFileSync('ask/interaction-model.json', 'utf8'));
  const apModel = JSON.parse(fs.readFileSync('ask/interaction-model-audioplayer.json', 'utf8'));
  const baseNames = baseModel.interactionModel.languageModel.intents.map((i) => i.name);
  const apNames = apModel.interactionModel.languageModel.intents.map((i) => i.name);

  assert.equal(baseModel.interactionModel.languageModel.invocationName, 'queue kindly');
  assert.equal(apModel.interactionModel.languageModel.invocationName, 'queue kindly');
  assert.equal(baseNames.length, 16);
  assert.equal(apNames.length, 18);
  assert.ok(apNames.includes('AMAZON.PauseIntent'));
  assert.ok(apNames.includes('AMAZON.ResumeIntent'));
});
