import test from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { DEFAULT_ASK_ROOT_CERTS, parseRootCertsPem } from '../src/core/ask-roots.mjs';
import {
  AskVerificationError,
  createCertCache,
  parseCertBoundaryMs,
  validateCertChainUrl,
  verifyAskRequest,
  verifyCertChain,
} from '../src/core/ask-verify.mjs';
import { createTestAskPki } from './helpers/x509-test-ca.mjs';

const SKILL_ID = 'amzn1.ask.skill.test-queuekindly';
const CERT_URL = 'https://s3.amazonaws.com/echo.api/echo-api-cert-test.pem';

function makeEnvelope(nowMs, appId = SKILL_ID, offsetMs = 0) {
  return {
    version: '1.0',
    session: {
      sessionId: 'amzn1.echo-api.session.test-1',
      application: { applicationId: appId },
      user: { userId: 'amzn1.ask.account.TEST' },
    },
    context: {
      System: {
        application: { applicationId: appId },
        user: { userId: 'amzn1.ask.account.TEST' },
        device: { supportedInterfaces: {} },
      },
    },
    request: {
      type: 'LaunchRequest',
      requestId: 'amzn1.echo-api.request.test-1',
      timestamp: new Date(nowMs + offsetMs).toISOString(),
    },
  };
}

test('SignatureCertChainUrl strictly enforces HTTPS, host, port 443, /echo.api/, no traversal', () => {
  assert.equal(validateCertChainUrl(CERT_URL).hostname, 's3.amazonaws.com');
  assert.equal(
    validateCertChainUrl('https://S3.AMAZONAWS.COM:443/echo.api/cert.pem').pathname,
    '/echo.api/cert.pem',
  );
  const bad = [
    null,
    'http://s3.amazonaws.com/echo.api/cert.pem',
    'https://evil.example.invalid/echo.api/cert.pem',
    'https://s3.amazonaws.com:8443/echo.api/cert.pem',
    'https://s3.amazonaws.com/echo.api/../other/cert.pem',
    'https://s3.amazonaws.com/echo.api/%2e%2e/other/cert.pem',
    'https://s3.amazonaws.com/not-echo/cert.pem',
    'https://user:pass@s3.amazonaws.com/echo.api/cert.pem',
    'https://s3.amazonaws.com/echo.api/',
    'https://s3.amazonaws.com/echo.api/cert.pem#frag',
  ];
  for (const url of bad) {
    assert.throws(() => validateCertChainUrl(url), AskVerificationError, `Expected reject: ${url}`);
  }
});

test('verifyCertChain validates full X.509 chain, SAN, validity dates, CA flag, and trusted root', () => {
  const nowMs = Date.now();
  const pki = createTestAskPki({ nowMs });

  const ok = verifyCertChain(pki.validChainPem, { nowMs, rootCerts: [pki.rootPem] });
  assert.ok(ok.publicKey);

  assert.throws(
    () => verifyCertChain(pki.wrongSanChainPem, { nowMs, rootCerts: [pki.rootPem] }),
    /SAN/,
  );
  assert.throws(
    () => verifyCertChain(pki.expiredChainPem, { nowMs, rootCerts: [pki.rootPem] }),
    /expired/,
  );
  assert.throws(
    () => verifyCertChain(pki.nonCaInterChainPem, { nowMs, rootCerts: [pki.rootPem] }),
    /CA/,
  );
  assert.throws(
    () => verifyCertChain(pki.rogueChainPem, { nowMs, rootCerts: [pki.rootPem] }),
    /trusted root/,
  );
});

test('Bundled DEFAULT_ASK_ROOT_CERTS provides valid CA anchors for Workers runtimes', () => {
  assert.ok(DEFAULT_ASK_ROOT_CERTS.length >= 4);
  for (const pem of DEFAULT_ASK_ROOT_CERTS) {
    const cert = new X509Certificate(pem);
    assert.equal(cert.ca, true);
  }
  const parsed = parseRootCertsPem(DEFAULT_ASK_ROOT_CERTS.slice(0, 2).join('\n'));
  assert.equal(parsed.length, 2);
  assert.deepEqual(parseRootCertsPem('not a cert'), []);
});

test('parseCertBoundaryMs handles both Node Date getters and workerd string-only X509 fields', () => {
  const fromStr = 'Dec 24 21:35:21 2026 GMT';
  const toStr = 'Jan 30 21:35:21 2027 GMT';
  const fromMs = Date.parse(fromStr);
  const toMs = Date.parse(toStr);

  // Node.js shape (Date getters present)
  const nodeCert = {
    validFromDate: new Date(fromMs),
    validToDate: new Date(toMs),
    validFrom: fromStr,
    validTo: toStr,
  };
  assert.equal(parseCertBoundaryMs(nodeCert, 'from'), fromMs);
  assert.equal(parseCertBoundaryMs(nodeCert, 'to'), toMs);

  // Cloudflare workerd shape (validFromDate/validToDate undefined)
  const workerdCert = {
    validFromDate: undefined,
    validToDate: undefined,
    validFrom: fromStr,
    validTo: toStr,
  };
  assert.equal(parseCertBoundaryMs(workerdCert, 'from'), fromMs);
  assert.equal(parseCertBoundaryMs(workerdCert, 'to'), toMs);

  // Missing or invalid fields return NaN so verifyCertChain fails closed
  assert.ok(Number.isNaN(parseCertBoundaryMs({}, 'from')));
  assert.ok(Number.isNaN(parseCertBoundaryMs({ validFrom: 'not-a-date' }, 'from')));
});

test('verifyAskRequest accepts valid signed requests and rejects tamper, stale timestamp, wrong skill, empty allowlist', async () => {
  const nowMs = Date.now();
  const pki = createTestAskPki({ nowMs });
  const cache = createCertCache();
  let fetchCalls = 0;
  const fetchCertChain = async () => {
    fetchCalls++;
    return pki.validChainPem;
  };

  const envelope = makeEnvelope(nowMs);
  const rawBody = Buffer.from(JSON.stringify(envelope), 'utf8');
  const sig = pki.signBody(rawBody);
  const headers = {
    SignatureCertChainUrl: CERT_URL,
    'Signature-256': sig,
  };

  const ok1 = await verifyAskRequest({
    headers,
    rawBody,
    parsedBody: envelope,
    allowedSkillIds: [SKILL_ID],
    nowMs,
    fetchCertChain,
    rootCerts: [pki.rootPem],
    certCache: cache,
  });
  assert.equal(ok1.applicationId, SKILL_ID);
  assert.equal(fetchCalls, 1);

  // Second request hits cert cache (zero re-fetch).
  await verifyAskRequest({
    headers,
    rawBody,
    parsedBody: envelope,
    allowedSkillIds: [SKILL_ID],
    nowMs,
    fetchCertChain,
    rootCerts: [pki.rootPem],
    certCache: cache,
  });
  assert.equal(fetchCalls, 1);

  // Tampered body bytes must fail.
  const tamperedBody = Buffer.from(JSON.stringify(envelope) + ' ', 'utf8');
  await assert.rejects(
    () =>
      verifyAskRequest({
        headers,
        rawBody: tamperedBody,
        parsedBody: envelope,
        allowedSkillIds: [SKILL_ID],
        nowMs,
        fetchCertChain,
        rootCerts: [pki.rootPem],
        certCache: cache,
      }),
    /Signature-256/,
  );

  // SHA-1-only request (no Signature-256) must be rejected.
  await assert.rejects(
    () =>
      verifyAskRequest({
        headers: { SignatureCertChainUrl: CERT_URL, Signature: sig },
        rawBody,
        parsedBody: envelope,
        allowedSkillIds: [SKILL_ID],
        nowMs,
        fetchCertChain,
        rootCerts: [pki.rootPem],
      }),
    /Signature-256/,
  );

  // Stale timestamp (>150s) must fail.
  const stale = makeEnvelope(nowMs, SKILL_ID, -151_000);
  const staleRaw = Buffer.from(JSON.stringify(stale), 'utf8');
  await assert.rejects(
    () =>
      verifyAskRequest({
        headers: { SignatureCertChainUrl: CERT_URL, 'Signature-256': pki.signBody(staleRaw) },
        rawBody: staleRaw,
        parsedBody: stale,
        allowedSkillIds: [SKILL_ID],
        nowMs,
        fetchCertChain,
        rootCerts: [pki.rootPem],
      }),
    /150-second/,
  );

  // Wrong skill ID and empty allowlist must fail closed.
  const wrongSkill = makeEnvelope(nowMs, 'amzn1.ask.skill.other');
  const wrongRaw = Buffer.from(JSON.stringify(wrongSkill), 'utf8');
  await assert.rejects(
    () =>
      verifyAskRequest({
        headers: { SignatureCertChainUrl: CERT_URL, 'Signature-256': pki.signBody(wrongRaw) },
        rawBody: wrongRaw,
        parsedBody: wrongSkill,
        allowedSkillIds: [SKILL_ID],
        nowMs,
        fetchCertChain,
        rootCerts: [pki.rootPem],
      }),
    /applicationId/,
  );
  await assert.rejects(
    () =>
      verifyAskRequest({
        headers,
        rawBody,
        parsedBody: envelope,
        allowedSkillIds: [],
        nowMs,
        fetchCertChain,
        rootCerts: [pki.rootPem],
      }),
    (err) => err instanceof AskVerificationError && err.code === 'no_skill_allowlist',
  );
});
