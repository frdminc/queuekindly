import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
  const baseIntents = baseModel.interactionModel.languageModel.intents;
  const apIntents = apModel.interactionModel.languageModel.intents;
  const baseNames = baseIntents.map((i) => i.name);
  const apNames = apIntents.map((i) => i.name);

  assert.equal(baseModel.interactionModel.languageModel.invocationName, 'queue kindly');
  assert.equal(apModel.interactionModel.languageModel.invocationName, 'queue kindly');
  assert.equal(baseNames.length, 16);
  assert.equal(apNames.length, 18);
  assert.ok(apNames.includes('AMAZON.PauseIntent'));
  assert.ok(apNames.includes('AMAZON.ResumeIntent'));

  const expectedListenSamples = [
    'listen to letters',
    'listen to messages',
    'play my messages',
    'play messages',
    'check queue',
  ];
  for (const [label, intents] of [
    ['base', baseIntents],
    ['audioplayer', apIntents],
  ]) {
    const listen = intents.find((i) => i.name === 'ListenIntent');
    assert.deepEqual(listen?.samples, expectedListenSamples, `${label} ListenIntent samples mismatch`);
    assert.equal(listen?.samples.includes('play'), false, `${label} must not include bare "play"`);

    const seenSamples = new Map();
    for (const intent of intents) {
      for (const sample of intent.samples ?? []) {
        const norm = sample.trim().toLowerCase().replace(/\s+/g, ' ');
        assert.equal(
          seenSamples.has(norm),
          false,
          `${label} duplicate/overlapping sample "${norm}" in ${seenSamples.get(norm)} and ${intent.name}`,
        );
        seenSamples.set(norm, intent.name);
      }
    }
  }

  // Keep all 16 shared intents strictly synchronized between base and AudioPlayer models.
  const apByName = new Map(apIntents.map((i) => [i.name, i]));
  for (const baseIntent of baseIntents) {
    assert.deepEqual(
      apByName.get(baseIntent.name),
      baseIntent,
      `Shared intent ${baseIntent.name} drifted between base and audioplayer models`,
    );
  }
});

test('Multi-recipient queued household announce, shared-blob prune safety, APL Play memo, MarkHeard count, and transcript export', async (t) => {
  const dir = tempDir(t);
  let nowMs = 1_700_000_000_000;
  const pki = createTestAskPki({ nowMs });
  const skillId = 'amzn1.ask.skill.announce-test';

  const srv = createNodeServer({
    dbPath: path.join(dir, 'qk.sqlite'),
    audioDir: path.join(dir, 'audio'),
    audioSigningSecret: 'announce-audio-hmac-secret-123456',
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
  const bob = srv.domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123', urgentOptIn: true });
  const carol = srv.domain.createPrincipal({ handle: 'carol', displayName: 'Carol', password: 'carol-password-123', urgentOptIn: false });
  srv.domain.addContact(alice.id, bob.id, 'Bob', { setDefault: true });
  srv.domain.addContact(alice.id, carol.id, 'Carol', { setDefault: false });
  srv.domain.addContact(bob.id, alice.id, 'Alice', { setDefault: true });
  srv.domain.addContact(carol.id, alice.id, 'Alice', { setDefault: true });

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

  // Urgent queued announce to 'all' MUST fail closed (403) because Carol has NOT opted in to urgent.
  const badUrgent = await fetch(`${base}/api/drafts/voice-memo`, {
    method: 'POST',
    headers: {
      Cookie: aliceWeb.cookie,
      'X-CSRF-Token': aliceWeb.csrf,
      'Content-Type': 'application/octet-stream',
      'X-QK-Recipient-Id': 'all',
      'X-QK-Urgent': '1',
    },
    body: makeMp3Bytes(64),
  });
  assert.equal(badUrgent.status, 403);

  // Non-urgent queued announce voice memo to 'all' with optional transcript succeeds.
  const upAll = await fetch(`${base}/api/drafts/voice-memo`, {
    method: 'POST',
    headers: {
      Cookie: aliceWeb.cookie,
      'X-CSRF-Token': aliceWeb.csrf,
      'Content-Type': 'application/octet-stream',
      'X-QK-Recipient-Id': 'all',
      'X-QK-Transcript': encodeURIComponent('Dinner is on the table'),
    },
    body: makeMp3Bytes(72),
  });
  assert.equal(upAll.status, 200);
  const upAllJson = await upAll.json();
  assert.equal(upAllJson.draft.recipientIds.length, 2);
  assert.match(upAllJson.draft.recipientLabel, /^All household \(2\):/);

  const delAll = await (
    await fetch(`${base}/api/drafts/deliver`, {
      method: 'POST',
      headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        draftId: upAllJson.draft.id,
        revision: upAllJson.draft.revision,
        nonce: upAllJson.draft.nonce,
      }),
    })
  ).json();
  assert.equal(delAll.status, 'sent');
  assert.equal(delAll.messageIds.length, 2);
  assert.equal(srv.domain.getInbox(bob.id).length, 1);
  assert.equal(srv.domain.getInbox(carol.id).length, 1);
  assert.equal(srv.domain.getIndicatorState(bob.id).desiredState, 'yellow');
  assert.equal(srv.domain.getIndicatorState(carol.id).desiredState, 'yellow');

  const bobMemo = srv.domain.getInbox(bob.id)[0];
  const carolMemo = srv.domain.getInbox(carol.id)[0];
  assert.equal(bobMemo.audioKey, carolMemo.audioKey);
  assert.equal(bobMemo.transcript, 'Dinner is on the table');
  const sharedKey = bobMemo.audioKey;

  // Transcript appears in recipient's /api/export.
  const bobExport = await (await fetch(`${base}/api/export`, { headers: { Cookie: bobWeb.cookie } })).json();
  assert.equal(bobExport.pendingInbox[0].transcript, 'Dinner is on the table');

  // APL read view shows 'Play memo' button when AudioPlayer + signing are active; tapping ['play', id] launches AudioPlayer.Play silently.
  const makeAplEnv = (token, req) => ({
    version: '1.0',
    session: { sessionId: 'apl-s', application: { applicationId: skillId }, user: { userId: 'u', accessToken: token } },
    context: {
      System: {
        application: { applicationId: skillId },
        user: { userId: 'u', accessToken: token },
        device: { supportedInterfaces: { 'Alexa.Presentation.APL': {}, AudioPlayer: {} } },
      },
    },
    request: { timestamp: new Date(nowMs).toISOString(), ...req },
  });

  const readTouch = await (
    await signAskPost(base, pki, skillId, nowMs, makeAplEnv(tokB, { type: 'Alexa.Presentation.APL.UserEvent', requestId: 'r-apl-read', arguments: ['read'] }))
  ).json();
  assert.equal(readTouch.response.outputSpeech, undefined);
  assert.match(JSON.stringify(readTouch.response.directives[0].document), /"Play memo"/);

  const playTouch = await (
    await signAskPost(base, pki, skillId, nowMs, makeAplEnv(tokB, { type: 'Alexa.Presentation.APL.UserEvent', requestId: 'r-apl-play', arguments: ['play', bobMemo.id] }))
  ).json();
  assert.equal(playTouch.response.outputSpeech, undefined);
  assert.equal(playTouch.response.shouldEndSession, true);
  assert.equal(playTouch.response.directives[0].type, 'AudioPlayer.Play');
  assert.ok(srv.domain.getInbox(bob.id)[0].offeredAt !== null);
  assert.equal(srv.domain.getInbox(bob.id)[0].acknowledgedAt, null);

  // Cross-user APL ['play', bobMemo.id] by Alice MUST fail safely.
  const crossPlay = await (
    await signAskPost(base, pki, skillId, nowMs, makeAplEnv(tokA, { type: 'Alexa.Presentation.APL.UserEvent', requestId: 'r-apl-cross', arguments: ['play', bobMemo.id] }))
  ).json();
  assert.equal(crossPlay.response.directives[0].type, 'Alexa.Presentation.APL.RenderDocument');
  assert.equal(crossPlay.response.directives[0].datasources.viewData.statusBanner, 'Not available.');

  // Queue a second text note to Bob so MarkHeardIntent reports remaining count.
  srv.domain.saveDraft(alice.id, { text: 'Second note', recipientId: bob.id, mode: 'web' });
  const d2 = srv.domain.getDraft(alice.id);
  srv.domain.deliverDraft(alice.id, { mode: 'web', draftId: d2.id, revision: d2.revision, nonce: d2.nonce });

  const mark1 = await (
    await signAskPost(base, pki, skillId, nowMs, makeAplEnv(tokB, { type: 'IntentRequest', requestId: 'r-mh-1', intent: { name: 'MarkHeardIntent', slots: {} } }))
  ).json();
  assert.match(mark1.response.outputSpeech.ssml, /Marked heard\. 1 waiting\./);

  await signAskPost(base, pki, skillId, nowMs, makeAplEnv(tokB, { type: 'IntentRequest', requestId: 'r-list-2', intent: { name: 'ListenIntent', slots: {} } }));
  const mark2 = await (
    await signAskPost(base, pki, skillId, nowMs, makeAplEnv(tokB, { type: 'IntentRequest', requestId: 'r-mh-2', intent: { name: 'MarkHeardIntent', slots: {} } }))
  ).json();
  assert.match(mark2.response.outputSpeech.ssml, /<speak>Marked heard\.<\/speak>/);

  // Shared-blob prune safety: advance 100d while Carol's copy is still UNREAD -> blob MUST survive!
  nowMs += 100 * 86_400_000;
  const p1 = srv.domain.pruneExpired();
  assert.equal(p1.ackMessages, 2);
  assert.deepEqual(p1.prunedAudioKeys, []);
  assert.ok(await srv.audioStore.get(sharedKey));

  // Once Carol acknowledges and retention passes, shared blob IS eligible for deletion.
  srv.domain.acknowledgeMessageById(carol.id, carolMemo.id);
  nowMs += 100 * 86_400_000;
  const p2 = srv.domain.pruneExpired();
  assert.equal(p2.ackMessages, 1);
  assert.deepEqual(p2.prunedAudioKeys, [sharedKey]);
  for (const k of p2.prunedAudioKeys) await srv.audioStore.delete(k);
  assert.equal(await srv.audioStore.get(sharedKey), null);
});

test('Reconciled /privacy & /terms pages, revokeAlexaAccess, and FK-safe deletePrincipal preserving shared blobs', async (t) => {
  const dir = tempDir(t);
  const srv = createNodeServer({
    dbPath: path.join(dir, 'qk.sqlite'),
    audioDir: path.join(dir, 'audio'),
    operatorName: 'Example Household <Ops>',
    privacyContact: 'privacy@example.invalid',
    host: '127.0.0.1',
    port: 0,
    displayName: 'Queue Kindly',
    cookieSecure: false,
    logFn: () => {},
  });

  const alice = srv.domain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const bob = srv.domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  const carol = srv.domain.createPrincipal({ handle: 'carol', displayName: 'Carol', password: 'carol-password-123' });
  srv.domain.addContact(alice.id, bob.id, 'Bob', { setDefault: true });
  srv.domain.addContact(alice.id, carol.id, 'Carol', { setDefault: false });
  srv.domain.addContact(bob.id, alice.id, 'Alice', { setDefault: true });
  srv.domain.addContact(carol.id, alice.id, 'Alice', { setDefault: true });

  const addr = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } catch {}
  });
  const base = `http://127.0.0.1:${addr.port}`;

  // /privacy and /terms render escaped operator metadata and disclose exact runtime data flows.
  const privHtml = await (await fetch(`${base}/privacy`)).text();
  assert.match(privHtml, /Example Household &lt;Ops&gt;/);
  assert.match(privHtml, /privacy@example\.invalid/);
  for (const token of ['alexa_user_id', 'scrypt', 'qk_session', '24-hour', '5-minute', 'children under 13', 'AES-256-GCM', 'AGPL-3.0-or-later']) {
    assert.ok(privHtml.includes(token), `Missing privacy disclosure: ${token}`);
  }
  const termsHtml = await (await fetch(`${base}/terms`)).text();
  assert.match(termsHtml, /Example Household &lt;Ops&gt;/);
  assert.match(termsHtml, /privacy@example\.invalid/);
  assert.match(termsHtml, /AGPL-3\.0-or-later/);

  // Bind Alexa link + OAuth tokens for Bob, then revokeAlexaAccess invalidates immediately.
  const client = { clientId: 'alexa-test', redirectUri: 'https://layla.amazon.com/api/skill/link/TEST' };
  const tokB = srv.domain.exchangeOAuthCode({ code: srv.domain.createOAuthCode({ principalId: bob.id, ...client }), ...client }).access_token;
  srv.domain.bindAlexaUser('amzn1.ask.account.BOB', bob.id);
  assert.ok(srv.domain.authenticateOAuthToken(tokB));
  const rev = srv.domain.revokeAlexaAccess(bob.id);
  assert.equal(rev.revokedLinks, 1);
  assert.ok(rev.revokedTokens >= 1);
  assert.equal(srv.domain.authenticateOAuthToken(tokB), null);

  // Alice sends a shared voice memo to Bob & Carol AND a solo voice memo draft by Bob.
  const aliceWeb = await loginAndCsrf(base, 'alice', 'alice-password-123');
  const bobWeb = await loginAndCsrf(base, 'bob', 'bob-password-123');
  const upShared = await (
    await fetch(`${base}/api/drafts/voice-memo`, {
      method: 'POST',
      headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'application/octet-stream', 'X-QK-Recipient-Id': 'all' },
      body: makeMp3Bytes(64),
    })
  ).json();
  await fetch(`${base}/api/drafts/deliver`, {
    method: 'POST',
    headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'application/json' },
    body: JSON.stringify({ draftId: upShared.draft.id, revision: upShared.draft.revision, nonce: upShared.draft.nonce }),
  });
  const sharedKey = upShared.draft.audioKey;

  const bobSolo = await (
    await fetch(`${base}/api/drafts/voice-memo`, {
      method: 'POST',
      headers: { Cookie: bobWeb.cookie, 'X-CSRF-Token': bobWeb.csrf, 'Content-Type': 'application/octet-stream' },
      body: makeM4aBytes(40),
    })
  ).json();
  const soloKey = bobSolo.draft.audioKey;

  // Delete Alice (who is Bob's & Carol's default_recipient_id AND sent shared memo to Bob & Carol).
  // Wait: deleting Alice removes messages WHERE from_id = alice, so test Bob deletion first for shared blob preservation!
  const delBob = srv.domain.deletePrincipal(bob.id);
  assert.equal(delBob.deleted, true);
  assert.deepEqual(delBob.orphanedAudioKeys, [soloKey]);
  assert.equal(srv.domain.getPrincipal(bob.id), null);
  assert.equal(srv.domain.getPrincipal(alice.id).defaultRecipientId, null);
  assert.ok(await srv.audioStore.get(sharedKey));

  // Verify soloKey is gone once caller deletes orphanedAudioKeys, and Carol still holds her shared copy.
  for (const k of delBob.orphanedAudioKeys) await srv.audioStore.delete(k);
  assert.equal(await srv.audioStore.get(soloKey), null);
  assert.equal(srv.domain.getInbox(carol.id).length, 1);

  // Deleting Alice clears Carol's default_recipient_id AND now orphans sharedKey cleanly with zero FK errors.
  const delAlice = srv.domain.deletePrincipal(alice.id);
  assert.equal(delAlice.deleted, true);
  assert.deepEqual(delAlice.orphanedAudioKeys, [sharedKey]);
  assert.equal(srv.domain.getPrincipal(carol.id).defaultRecipientId, null);
  for (const k of delAlice.orphanedAudioKeys) await srv.audioStore.delete(k);
  assert.equal(await srv.audioStore.get(sharedKey), null);
});

test('CodeRabbit #2 & #3: Resume aligns cursor before Mark heard, and PlaybackController.Next preserves cursor when next item is unplayable', async (t) => {
  const dir = tempDir(t);
  let nowMs = 1_700_000_000_000;
  const pki = createTestAskPki({ nowMs });
  const skillId = 'amzn1.ask.skill.cursor-test';
  const srv = createNodeServer({
    dbPath: path.join(dir, 'qk.sqlite'),
    audioDir: path.join(dir, 'audio'),
    audioSigningSecret: 'cursor-audio-hmac-secret-123456',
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
  srv.domain.addContact(alice.id, bob.id, 'Bob', { setDefault: true });
  const client = { clientId: 'alexa-test', redirectUri: 'https://layla.amazon.com/api/skill/link/TEST' };
  const tokB = srv.domain.exchangeOAuthCode({ code: srv.domain.createOAuthCode({ principalId: bob.id, ...client }), ...client }).access_token;

  const mp3Key = buildAudioKey(alice.id, 'memo-a', 'mp3');
  await srv.audioStore.put(mp3Key, makeMp3Bytes(64), { contentType: 'audio/mpeg' });
  srv.domain.saveDraft(alice.id, { kind: 'voice_memo', audioKey: mp3Key, audioMime: 'audio/mpeg', recipientId: bob.id, mode: 'web' });
  const dA = srv.domain.getDraft(alice.id);
  const memoA = srv.domain.deliverDraft(alice.id, { mode: 'web', draftId: dA.id, revision: dA.revision, nonce: dA.nonce }).messageId;
  nowMs += 1000;

  srv.domain.saveDraft(alice.id, { text: 'Plain text B', recipientId: bob.id, mode: 'web' });
  const dB = srv.domain.getDraft(alice.id);
  const noteB = srv.domain.deliverDraft(alice.id, { mode: 'web', draftId: dB.id, revision: dB.revision, nonce: dB.nonce }).messageId;

  const addr = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } catch {}
  });
  const base = `http://127.0.0.1:${addr.port}`;

  const makeAsk = (req, extra = {}) => ({
    version: '1.0',
    session: { sessionId: 'c-s', application: { applicationId: skillId }, user: { userId: 'u', accessToken: tokB } },
    context: {
      System: {
        application: { applicationId: skillId },
        user: { userId: 'u', accessToken: tokB },
        device: { supportedInterfaces: { AudioPlayer: {} } },
      },
      ...(extra.audioPlayer ? { AudioPlayer: extra.audioPlayer } : {}),
    },
    request: { timestamp: new Date(nowMs).toISOString(), ...req },
  });

  // Start playing memo A, then press Next (note B is text -> unplayable!).
  // Cursor MUST remain on memo A and note B MUST NOT be marked offered!
  await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'IntentRequest', requestId: 'c-listen', intent: { name: 'ListenIntent', slots: {} } }));
  assert.equal(srv.domain.getCursor(bob.id), memoA);

  const pcNext = await (
    await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'PlaybackController.NextCommandIssued', requestId: 'c-next' }))
  ).json();
  assert.deepEqual(pcNext, { version: '1.0', response: {} });
  assert.equal(srv.domain.getCursor(bob.id), memoA);
  assert.equal(srv.domain.getMessageForPrincipal(bob.id, noteB).offeredAt, null);

  // Move cursor manually to note B, then Resume memo A -> cursor MUST align back to memo A!
  // Subsequent MarkHeardIntent MUST acknowledge memo A, leaving note B unread!
  srv.domain.setCursorAndOffer(bob.id, noteB);
  const resA = await (
    await signAskPost(
      base,
      pki,
      skillId,
      nowMs,
      makeAsk(
        { type: 'IntentRequest', requestId: 'c-resume', intent: { name: 'AMAZON.ResumeIntent', slots: {} } },
        { audioPlayer: { token: `qk-msg:${memoA}`, offsetInMilliseconds: 1200 } },
      ),
    )
  ).json();
  assert.equal(resA.response.directives[0].type, 'AudioPlayer.Play');
  assert.equal(srv.domain.getCursor(bob.id), memoA);

  const mh = await (
    await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'IntentRequest', requestId: 'c-mh', intent: { name: 'MarkHeardIntent', slots: {} } }))
  ).json();
  assert.match(mh.response.outputSpeech.ssml, /Marked heard\. 1 waiting\./);
  assert.ok(srv.domain.getMessageForPrincipal(bob.id, memoA).acknowledgedAt !== null);
  assert.equal(srv.domain.getMessageForPrincipal(bob.id, noteB).acknowledgedAt, null);

  // CodeRabbit 5112375758: resuming ALREADY-acknowledged memo A while cursor points to unread note B
  // MUST clear the cursor so a subsequent MarkHeardIntent cannot silently acknowledge unread note B.
  srv.domain.setCursorAndOffer(bob.id, noteB);
  assert.equal(srv.domain.getCursor(bob.id), noteB);
  const resAcked = await (
    await signAskPost(
      base,
      pki,
      skillId,
      nowMs,
      makeAsk(
        { type: 'IntentRequest', requestId: 'c-resume-acked', intent: { name: 'AMAZON.ResumeIntent', slots: {} } },
        { audioPlayer: { token: `qk-msg:${memoA}`, offsetInMilliseconds: 500 } },
      ),
    )
  ).json();
  assert.equal(resAcked.response.directives[0].type, 'AudioPlayer.Play');
  assert.equal(srv.domain.getCursor(bob.id), null);

  const mhAfterAcked = await (
    await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'IntentRequest', requestId: 'c-mh-acked', intent: { name: 'MarkHeardIntent', slots: {} } }))
  ).json();
  assert.match(mhAfterAcked.response.outputSpeech.ssml, /No current message/);
  assert.equal(srv.domain.getMessageForPrincipal(bob.id, noteB).acknowledgedAt, null);
});

test('CodeRabbit 5111722108: durable audio_cleanup_queue retries failures in Worker backup, Node timer, and CLI prune', async (t) => {
  // 1. Worker scheduled() backup with 2 expired acknowledged memos where delete fails on #1.
  let nowMs = 1_700_000_000_000;
  const mockDo = createMockDoCtx();
  const backupBucket = createMockR2Bucket();
  const baseAudio = createMockR2Bucket();
  let failKey = '';
  const flakyAudioBucket = {
    items: baseAudio.items,
    put: (k, v, o) => baseAudio.put(k, v, o),
    get: (k) => baseAudio.get(k),
    async delete(k) {
      if (k === failKey) throw new Error('temporary r2 delete error secret-cleanup-tok');
      return baseAudio.delete(k);
    },
  };
  const env = {
    SKILL_DISPLAY_NAME: 'Queue Kindly',
    BACKUP_PASSPHRASE: 'cf-backup-passphrase-1234',
    BACKUP_BUCKET: backupBucket,
    AUDIO_BUCKET: flakyAudioBucket,
    __now: () => nowMs,
  };
  const vault = new QueueKindlyVault(mockDo.ctx, env);
  env.VAULT = { idFromName: () => 'primary-id', get: () => vault };
  const cfDomain = createDomain(vault.store, { now: () => nowMs });
  const a = cfDomain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const b = cfDomain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  cfDomain.addContact(a.id, b.id, 'Bob', { setDefault: true });

  const key1 = buildAudioKey(a.id, 'exp-1', 'mp3');
  const key2 = buildAudioKey(a.id, 'exp-2', 'mp3');
  await baseAudio.put(key1, makeMp3Bytes(32), { contentType: 'audio/mpeg' });
  await baseAudio.put(key2, makeMp3Bytes(32), { contentType: 'audio/mpeg' });
  for (const k of [key1, key2]) {
    cfDomain.saveDraft(a.id, { kind: 'voice_memo', audioKey: k, audioMime: 'audio/mpeg', recipientId: b.id, mode: 'web' });
    const dr = cfDomain.getDraft(a.id);
    const mid = cfDomain.deliverDraft(a.id, { mode: 'web', draftId: dr.id, revision: dr.revision, nonce: dr.nonce }).messageId;
    cfDomain.acknowledgeMessageById(b.id, mid);
  }
  nowMs += 100 * 86_400_000;
  failKey = key1;

  await workerDefault.scheduled({}, env);
  // Backup MUST still have been written despite audio delete failure!
  assert.equal(backupBucket.items.size, 1);
  assert.equal(await baseAudio.get(key2), null);
  assert.ok(await baseAudio.get(key1));
  const pending1 = cfDomain.listPendingAudioCleanup();
  assert.equal(pending1.length, 1);
  assert.equal(pending1[0].audioKey, key1);
  assert.equal(pending1[0].attempts, 1);

  // Next scheduled() retries and drains key1 cleanly.
  failKey = '';
  await workerDefault.scheduled({}, env);
  assert.equal(await baseAudio.get(key1), null);
  assert.equal(cfDomain.listPendingAudioCleanup().length, 0);
  mockDo.backing.close();

  // 2. Node server runPruneAndCleanup() isolates single-key failures without throwing and logs audio_cleanup_error.
  const dir = tempDir(t);
  const logs = [];
  let nodeNow = 1_700_000_000_000;
  const fsBacking = createFsAudioStore(path.join(dir, 'node-audio'));
  let nodeFailKey = '';
  const flakyNodeAudio = {
    kind: 'fs',
    put: (k, v, o) => fsBacking.put(k, v, o),
    get: (k) => fsBacking.get(k),
    async delete(k) {
      if (k === nodeFailKey) throw new Error('disk busy secret-tok');
      return fsBacking.delete(k);
    },
  };
  const srv = createNodeServer({
    dbPath: path.join(dir, 'node.sqlite'),
    audioStore: flakyNodeAudio,
    now: () => nodeNow,
    logFn: (e) => logs.push(e),
  });
  t.after(async () => {
    try { await srv.close(); } catch {}
  });
  const na = srv.domain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const nb = srv.domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  srv.domain.addContact(na.id, nb.id, 'Bob', { setDefault: true });
  const nk1 = buildAudioKey(na.id, 'node-1', 'mp3');
  const nk2 = buildAudioKey(na.id, 'node-2', 'mp3');
  await fsBacking.put(nk1, makeMp3Bytes(32), { contentType: 'audio/mpeg' });
  await fsBacking.put(nk2, makeMp3Bytes(32), { contentType: 'audio/mpeg' });
  for (const k of [nk1, nk2]) {
    srv.domain.saveDraft(na.id, { kind: 'voice_memo', audioKey: k, audioMime: 'audio/mpeg', recipientId: nb.id, mode: 'web' });
    const dr = srv.domain.getDraft(na.id);
    const mid = srv.domain.deliverDraft(na.id, { mode: 'web', draftId: dr.id, revision: dr.revision, nonce: dr.nonce }).messageId;
    srv.domain.acknowledgeMessageById(nb.id, mid);
  }
  nodeNow += 100 * 86_400_000;
  nodeFailKey = nk1;
  const run1 = await srv.runPruneAndCleanup();
  assert.deepEqual(run1.cleanup.deleted, [nk2]);
  assert.equal(run1.cleanup.failed.length, 1);
  assert.equal(run1.cleanup.failed[0].audioKey, nk1);
  assert.ok(logs.some((e) => e.event === 'audio_cleanup_error' && e.audioKey === nk1));
  assert.ok(await fsBacking.get(nk1));
  assert.equal(await fsBacking.get(nk2), null);

  nodeFailKey = '';
  const run2 = await srv.runPruneAndCleanup();
  assert.deepEqual(run2.cleanup.deleted, [nk1]);
  assert.equal(run2.cleanup.remaining, 0);
  assert.equal(await fsBacking.get(nk1), null);

  // 3. CLI prune WITHOUT audioDir exits non-zero and preserves queue; WITH audioDir deletes file & empties queue.
  const cliDb = path.join(dir, 'cli.sqlite');
  const cliAudioDir = path.join(dir, 'cli-audio');
  const cliStore = openSqliteStore(cliDb);
  let cliNow = Date.now() - 120 * 86_400_000;
  const cliDomain = createDomain(cliStore, { now: () => cliNow });
  const ca = cliDomain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const cb = cliDomain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  cliDomain.addContact(ca.id, cb.id, 'Bob', { setDefault: true });
  const ck = buildAudioKey(ca.id, 'cli-1', 'mp3');
  const cliAudio = createFsAudioStore(cliAudioDir);
  await cliAudio.put(ck, makeMp3Bytes(32), { contentType: 'audio/mpeg' });
  cliDomain.saveDraft(ca.id, { kind: 'voice_memo', audioKey: ck, audioMime: 'audio/mpeg', recipientId: cb.id, mode: 'web' });
  const cdr = cliDomain.getDraft(ca.id);
  const cmid = cliDomain.deliverDraft(ca.id, { mode: 'web', draftId: cdr.id, revision: cdr.revision, nonce: cdr.nonce }).messageId;
  cliDomain.acknowledgeMessageById(cb.id, cmid);
  cliStore.close();

  const cliPath = path.resolve(process.cwd(), 'src/server/cli.mjs');
  const withoutDir = spawnSync(process.execPath, [cliPath, 'prune', cliDb], { encoding: 'utf8' });
  assert.equal(withoutDir.status, 1);
  const out1 = JSON.parse(withoutDir.stdout);
  assert.equal(out1.ok, false);
  assert.equal(out1.error, 'audio_dir_required_for_pending_cleanup');
  assert.deepEqual(out1.pendingAudioCleanup, [ck]);
  assert.ok(await cliAudio.get(ck));

  const withDir = spawnSync(process.execPath, [cliPath, 'prune', cliDb, cliAudioDir], { encoding: 'utf8' });
  assert.equal(withDir.status, 0);
  const out2 = JSON.parse(withDir.stdout);
  assert.equal(out2.ok, true);
  assert.deepEqual(out2.cleanup.deleted, [ck]);
  assert.equal(out2.cleanup.remaining, 0);
  assert.equal(await cliAudio.get(ck), null);
});

test('CodeRabbit 5111722112: ASK cancel/replace deletes draft audio immediately while preserving delivered audio and retrying storage failures', async (t) => {
  const dir = tempDir(t);
  let nowMs = 1_700_000_000_000;
  const pki = createTestAskPki({ nowMs });
  const skillId = 'amzn1.ask.skill.draft-cleanup';
  const fsBacking = createFsAudioStore(path.join(dir, 'audio'));
  let failDeleteKey = '';
  const flakyAudio = {
    kind: 'fs',
    put: (k, v, o) => fsBacking.put(k, v, o),
    get: (k) => fsBacking.get(k),
    async delete(k) {
      if (k === failDeleteKey) throw new Error('transient delete error');
      return fsBacking.delete(k);
    },
  };
  const srv = createNodeServer({
    dbPath: path.join(dir, 'qk.sqlite'),
    audioStore: flakyAudio,
    audioSigningSecret: 'draft-cleanup-hmac-secret-123456',
    publicOrigin: 'https://edge.example.invalid',
    allowedSkillIds: [skillId],
    askVerifierOpts: { fetchCertChain: async () => pki.validChainPem, rootCerts: [pki.rootPem] },
    now: () => nowMs,
    logFn: () => {},
  });
  const addr = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } catch {}
  });
  const base = `http://127.0.0.1:${addr.port}`;

  const alice = srv.domain.createPrincipal({ handle: 'alice', displayName: 'Alice', password: 'alice-password-123' });
  const bob = srv.domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123' });
  srv.domain.addContact(alice.id, bob.id, 'Bob', { setDefault: true });
  const client = { clientId: 'alexa-test', redirectUri: 'https://layla.amazon.com/api/skill/link/TEST' };
  const tokA = srv.domain.exchangeOAuthCode({ code: srv.domain.createOAuthCode({ principalId: alice.id, ...client }), ...client }).access_token;

  const makeAsk = (req, withApl = true) => ({
    version: '1.0',
    session: { sessionId: 'dc-sess', application: { applicationId: skillId }, user: { userId: 'ua', accessToken: tokA } },
    context: {
      System: {
        application: { applicationId: skillId },
        user: { userId: 'ua', accessToken: tokA },
        device: { supportedInterfaces: withApl ? { 'Alexa.Presentation.APL': {} } : {} },
      },
    },
    request: { timestamp: new Date(nowMs).toISOString(), ...req },
  });

  async function stageMemo(tag) {
    const key = buildAudioKey(alice.id, tag, 'mp3');
    await fsBacking.put(key, makeMp3Bytes(40), { contentType: 'audio/mpeg' });
    const draft = srv.domain.saveDraft(alice.id, { kind: 'voice_memo', audioKey: key, audioMime: 'audio/mpeg', recipientId: bob.id, mode: 'voice', sessionId: 'dc-sess' });
    return { key, draft };
  }

  // 1. LaunchRequest preserves draft audio blob.
  const m1 = await stageMemo('m-keep-launch');
  await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'LaunchRequest', requestId: 'dc-1' }));
  assert.ok(await fsBacking.get(m1.key));

  // 2. AMAZON.CancelIntent deletes draft audio immediately.
  const cancelRes = await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'IntentRequest', requestId: 'dc-2', intent: { name: 'AMAZON.CancelIntent', slots: {} } }));
  assert.equal(cancelRes.status, 200);
  assert.equal(await fsBacking.get(m1.key), null);
  assert.equal(srv.domain.listPendingAudioCleanup().length, 0);

  // 3. DictateIntent replacing voice memo deletes old blob immediately.
  const m2 = await stageMemo('m-replace-dictate');
  await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'IntentRequest', requestId: 'dc-3', intent: { name: 'DictateIntent', slots: { note: { value: 'Hello Bob' } } } }));
  assert.equal(await fsBacking.get(m2.key), null);
  assert.equal(srv.domain.listPendingAudioCleanup().length, 0);

  // 4. APL review replacing voice memo deletes old blob immediately.
  const m3 = await stageMemo('m-replace-apl');
  await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'Alexa.Presentation.APL.UserEvent', requestId: 'dc-4', arguments: ['review'], components: { draftText: { value: 'Typed replacement' } } }));
  assert.equal(await fsBacking.get(m3.key), null);

  // 5. APL cancel deletes draft audio immediately.
  const m4 = await stageMemo('m-apl-cancel');
  await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'Alexa.Presentation.APL.UserEvent', requestId: 'dc-5', arguments: ['cancel'] }));
  assert.equal(await fsBacking.get(m4.key), null);

  // 6. APL deliver preserves delivered message blob!
  const m5 = await stageMemo('m-deliver');
  const delRes = await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'Alexa.Presentation.APL.UserEvent', requestId: 'dc-6', arguments: ['deliver', m5.draft.id, String(m5.draft.revision), m5.draft.nonce] }));
  assert.equal(delRes.status, 200);
  assert.ok(await fsBacking.get(m5.key));
  assert.equal(srv.domain.getInbox(bob.id).length, 1);

  // 7. Transient delete failure during ASK cancel still returns 200 and leaves key durably queued until drainAudioCleanup succeeds.
  const m6 = await stageMemo('m-fail-cancel');
  failDeleteKey = m6.key;
  const failRes = await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'IntentRequest', requestId: 'dc-7', intent: { name: 'AMAZON.CancelIntent', slots: {} } }));
  assert.equal(failRes.status, 200);
  assert.ok(await fsBacking.get(m6.key));
  assert.deepEqual(srv.domain.listPendingAudioCleanup().map((r) => r.audioKey), [m6.key]);

  failDeleteKey = '';
  const drained = await srv.domain.drainAudioCleanup(flakyAudio);
  assert.deepEqual(drained.deleted, [m6.key]);
  assert.equal(drained.remaining, 0);
  assert.equal(await fsBacking.get(m6.key), null);
});

test('Interrupt-safe paused voice-memo draft re-review on Web (/api/drafts/rereview) and ASK read-back', async (t) => {
  const dir = tempDir(t);
  let nowMs = 1_700_000_000_000;
  const pki = createTestAskPki({ nowMs });
  const skillId = 'amzn1.ask.skill.rereview-test';

  const srv = createNodeServer({
    dbPath: path.join(dir, 'qk.sqlite'),
    audioDir: path.join(dir, 'audio'),
    audioSigningSecret: 'rereview-hmac-secret-1234567890',
    publicOrigin: 'https://staging.example.invalid',
    host: '127.0.0.1',
    port: 0,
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
  const bob = srv.domain.createPrincipal({ handle: 'bob', displayName: 'Bob', password: 'bob-password-123', urgentOptIn: true });
  const carol = srv.domain.createPrincipal({ handle: 'carol', displayName: 'Carol', password: 'carol-password-123', urgentOptIn: true });
  srv.domain.addContact(alice.id, bob.id, 'Bob', { setDefault: true });
  srv.domain.addContact(alice.id, carol.id, 'Carol', { setDefault: false });
  const client = { clientId: 'alexa-test', redirectUri: 'https://layla.amazon.com/api/skill/link/TEST' };
  const tokA = srv.domain.exchangeOAuthCode({ code: srv.domain.createOAuthCode({ principalId: alice.id, ...client }), ...client }).access_token;

  const addr = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } catch {}
  });
  const base = `http://127.0.0.1:${addr.port}`;
  const aliceWeb = await loginAndCsrf(base, 'alice', 'alice-password-123');

  // UI renders paused voice-memo recovery controls and server-side rereview call.
  const pageHtml = await (await fetch(`${base}/`, { headers: { Cookie: aliceWeb.cookie } })).text();
  const appJs = await (await fetch(`${base}/app.js`)).text();
  for (const id of ['paused-voice-box', 'rereview-voice-btn', 'discard-paused-voice-btn']) {
    assert.ok(pageHtml.includes(`id="${id}"`), `Missing HTML element #${id}`);
  }
  assert.ok(appJs.includes('/api/drafts/rereview'));

  // No draft -> 404 no_draft.
  const emptyRe = await fetch(`${base}/api/drafts/rereview`, {
    method: 'POST',
    headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf },
  });
  assert.equal(emptyRe.status, 404);
  assert.equal((await emptyRe.json()).code, 'no_draft');

  // Upload uncaptioned MP3 voice memo (12s) -> confirmationActive: true.
  const up = await (
    await fetch(`${base}/api/drafts/voice-memo`, {
      method: 'POST',
      headers: {
        Cookie: aliceWeb.cookie,
        'X-CSRF-Token': aliceWeb.csrf,
        'Content-Type': 'application/octet-stream',
        'X-QK-Recipient-Id': bob.id,
        'X-QK-Duration-Ms': '12000',
      },
      body: makeMp3Bytes(64),
    })
  ).json();
  const initialDraft = up.draft;
  const memoKey = initialDraft.audioKey;

  const st1 = await (await fetch(`${base}/api/state`, { headers: { Cookie: aliceWeb.cookie } })).json();
  assert.equal(st1.draft.confirmationActive, true);

  // Expire 30s review window: draft + audio preview survive, Deliver fails closed.
  nowMs += 31_000;
  const st2 = await (await fetch(`${base}/api/state`, { headers: { Cookie: aliceWeb.cookie } })).json();
  assert.equal(st2.draft.confirmationActive, false);
  assert.equal((await fetch(`${base}/api/drafts/audio`, { headers: { Cookie: aliceWeb.cookie } })).status, 200);
  const expDel = await (
    await fetch(`${base}/api/drafts/deliver`, {
      method: 'POST',
      headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftId: initialDraft.id, revision: initialDraft.revision, nonce: initialDraft.nonce }),
    })
  ).json();
  assert.equal(expDel.status, 'review_required');
  assert.equal(expDel.reason, 'expired');

  // Re-review requires CSRF (403 without token).
  const noCsrf = await fetch(`${base}/api/drafts/rereview`, {
    method: 'POST',
    headers: { Cookie: aliceWeb.cookie },
  });
  assert.equal(noCsrf.status, 403);

  // Re-review with CSRF refreshes confirmationActive, revision, and nonce while preserving audioKey.
  const reRes = await fetch(`${base}/api/drafts/rereview`, {
    method: 'POST',
    headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf },
  });
  assert.equal(reRes.status, 200);
  const renewed = (await reRes.json()).draft;
  assert.equal(renewed.confirmationActive, true);
  assert.equal(renewed.audioKey, memoKey);
  assert.equal(renewed.revision, initialDraft.revision + 1);
  assert.notEqual(renewed.nonce, initialDraft.nonce);

  // Old revision/nonce MUST be rejected; renewed revision/nonce delivers once and preserves blob.
  const staleDel = await (
    await fetch(`${base}/api/drafts/deliver`, {
      method: 'POST',
      headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftId: initialDraft.id, revision: initialDraft.revision, nonce: initialDraft.nonce }),
    })
  ).json();
  assert.equal(staleDel.status, 'review_required');

  const okDel = await (
    await fetch(`${base}/api/drafts/deliver`, {
      method: 'POST',
      headers: { Cookie: aliceWeb.cookie, 'X-CSRF-Token': aliceWeb.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftId: renewed.id, revision: renewed.revision, nonce: renewed.nonce }),
    })
  ).json();
  assert.equal(okDel.status, 'sent');
  assert.ok(await srv.audioStore.get(memoKey));

  // ASK voice read-back for uncaptioned voice memo (ReviewDraftIntent) avoids broken ": .".
  const makeAsk = (req) => ({
    version: '1.0',
    session: { sessionId: 'rr-sess', application: { applicationId: skillId }, user: { userId: 'ua', accessToken: tokA } },
    context: { System: { application: { applicationId: skillId }, user: { userId: 'ua', accessToken: tokA }, device: { supportedInterfaces: {} } } },
    request: { timestamp: new Date(nowMs).toISOString(), ...req },
  });
  const key2 = buildAudioKey(alice.id, 'ask-rb-1', 'mp3');
  await srv.audioStore.put(key2, makeMp3Bytes(48), { contentType: 'audio/mpeg' });
  srv.domain.saveDraft(alice.id, { kind: 'voice_memo', audioKey: key2, audioMime: 'audio/mpeg', audioDurationMs: 12000, recipientId: bob.id, mode: 'web' });
  const rb1 = await (await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'IntentRequest', requestId: 'rr-1', intent: { name: 'ReviewDraftIntent', slots: {} } }))).json();
  assert.equal(rb1.response.outputSpeech.ssml, '<speak>Voice memo to Bob (0:12). Deliver or cancel.</speak>');

  // ASK ComposeIntent on urgent captioned multi-recipient voice memo includes urgency, duration, and caption, then DeliverIntent sends both copies.
  const key3 = buildAudioKey(alice.id, 'ask-rb-2', 'mp3');
  await srv.audioStore.put(key3, makeMp3Bytes(48), { contentType: 'audio/mpeg' });
  srv.domain.saveDraft(alice.id, {
    kind: 'voice_memo',
    audioKey: key3,
    audioMime: 'audio/mpeg',
    audioDurationMs: 8000,
    text: 'Dinner at six',
    recipientId: 'all',
    urgent: true,
    mode: 'web',
  });
  const rb2 = await (await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'IntentRequest', requestId: 'rr-2', intent: { name: 'ComposeIntent', slots: {} } }))).json();
  assert.match(
    rb2.response.outputSpeech.ssml,
    /^<speak>Urgent\. Voice memo to All household \(2\): (Bob, Carol|Carol, Bob) \(0:08\): Dinner at six\. Deliver or cancel\.<\/speak>$/,
  );

  const delAsk = await (await signAskPost(base, pki, skillId, nowMs, makeAsk({ type: 'IntentRequest', requestId: 'rr-3', intent: { name: 'DeliverIntent', slots: {} } }))).json();
  assert.equal(delAsk.response.outputSpeech.ssml, '<speak>Sent.</speak>');
  assert.equal(srv.domain.getInbox(bob.id).length, 2);
  assert.equal(srv.domain.getInbox(carol.id).length, 1);
  assert.ok(await srv.audioStore.get(key3));
});
