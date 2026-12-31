// @ts-check
// Official Amazon Alexa Skills Kit (ASK) HTTPS request verifier.
// Uses Node.js built-in node:crypto X509Certificate + node:tls rootCertificates (no external deps).
// Reference: https://developer.amazon.com/en-US/docs/alexa/custom-skills/host-a-custom-skill-as-a-web-service.html
import { X509Certificate, createVerify } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { DEFAULT_ASK_ROOT_CERTS } from './ask-roots.mjs';

export const ASK_TIMESTAMP_TOLERANCE_MS = 150_000;
const EXPECTED_SAN_HOST = 'echo-api.amazon.com';
const MAX_CERT_CHAIN_LEN = 10;
const MAX_CACHE_ENTRIES = 32;
const CERT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export class AskVerificationError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'AskVerificationError';
    this.code = code;
  }
}

/**
 * Case-insensitive header lookup over plain objects or Fetch Headers.
 * @param {Headers | Record<string, string | string[] | undefined>} headers
 * @param {string} name
 * @returns {string | null}
 */
function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof /** @type {any} */ (headers).get === 'function') {
    const val = /** @type {Headers} */ (headers).get(name);
    return val ? val.trim() : null;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return v[0]?.trim() ?? null;
      return typeof v === 'string' ? v.trim() : null;
    }
  }
  return null;
}

/**
 * Strictly validate Amazon's SignatureCertChainUrl format before fetching.
 * @param {string | null} urlStr
 * @returns {URL}
 */
export function validateCertChainUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') {
    throw new AskVerificationError('missing_cert_url', 'Missing SignatureCertChainUrl header.');
  }
  if (/[\x00-\x20\x7f\\]/.test(urlStr)) {
    throw new AskVerificationError('invalid_cert_url', 'Invalid characters in SignatureCertChainUrl.');
  }
  // Reject traversal segments before URL normalization collapses them.
  const lowerRaw = urlStr.toLowerCase();
  if (lowerRaw.includes('/./') || lowerRaw.includes('/../') || lowerRaw.endsWith('/..') || lowerRaw.includes('%2e') || lowerRaw.includes('%5c')) {
    throw new AskVerificationError('invalid_cert_url', 'Path traversal not allowed in SignatureCertChainUrl.');
  }
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new AskVerificationError('invalid_cert_url', 'Malformed SignatureCertChainUrl.');
  }
  if (parsed.protocol !== 'https:') {
    throw new AskVerificationError('invalid_cert_url', 'SignatureCertChainUrl must use HTTPS.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new AskVerificationError('invalid_cert_url', 'Userinfo not allowed in SignatureCertChainUrl.');
  }
  if (parsed.hostname.toLowerCase() !== 's3.amazonaws.com') {
    throw new AskVerificationError('invalid_cert_url', 'SignatureCertChainUrl host must be s3.amazonaws.com.');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new AskVerificationError('invalid_cert_url', 'SignatureCertChainUrl port must be 443.');
  }
  if (parsed.hash !== '') {
    throw new AskVerificationError('invalid_cert_url', 'Fragment not allowed in SignatureCertChainUrl.');
  }
  if (!parsed.pathname.startsWith('/echo.api/') || parsed.pathname.length <= '/echo.api/'.length) {
    throw new AskVerificationError('invalid_cert_url', 'SignatureCertChainUrl path must start with /echo.api/.');
  }
  return parsed;
}

/**
 * Split a PEM certificate bundle into individual PEM certificate strings.
 * @param {string} pemText
 */
function parsePemCerts(pemText) {
  if (typeof pemText !== 'string') {
    throw new AskVerificationError('invalid_cert_chain', 'Certificate chain must be text.');
  }
  const matches = pemText.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!matches || matches.length === 0 || matches.length > MAX_CERT_CHAIN_LEN) {
    throw new AskVerificationError('invalid_cert_chain', 'Certificate chain length out of bounds.');
  }
  return matches.map((pem) => {
    try {
      return new X509Certificate(pem);
    } catch {
      throw new AskVerificationError('invalid_cert_chain', 'Failed to parse X.509 certificate.');
    }
  });
}

/**
 * Parse trusted root CA PEMs once per call site.
 * @param {readonly string[]} pems
 */
function loadTrustedRoots(pems) {
  /** @type {X509Certificate[]} */
  const roots = [];
  for (const pem of pems) {
    try {
      roots.push(new X509Certificate(pem));
    } catch {
      // Skip unparseable store entries.
    }
  }
  return roots;
}

/**
 * Parse X509Certificate validity boundary in milliseconds across Node.js and Cloudflare workerd
 * (workerd omits validFromDate/validToDate getters and exposes only validFrom/validTo strings).
 * @param {any} cert
 * @param {'from' | 'to'} which
 * @returns {number}
 */
export function parseCertBoundaryMs(cert, which) {
  const dateObj = which === 'from' ? cert?.validFromDate : cert?.validToDate;
  if (dateObj instanceof Date) {
    return dateObj.getTime();
  }
  const raw = which === 'from' ? cert?.validFrom : cert?.validTo;
  return typeof raw === 'string' ? Date.parse(raw) : NaN;
}

/**
 * Verify the full X.509 certificate chain for an Alexa request.
 * @param {string} pemText
 * @param {{ nowMs?: number, rootCerts?: readonly string[] }} [opts]
 */
export function verifyCertChain(pemText, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const certs = parsePemCerts(pemText);
  const defaultRoots = rootCertificates.length > 0 ? rootCertificates : DEFAULT_ASK_ROOT_CERTS;
  const roots = loadTrustedRoots(opts.rootCerts ?? defaultRoots);
  if (roots.length === 0) {
    throw new AskVerificationError('untrusted_root', 'No trusted root CAs configured for ASK verification.');
  }
  const rootFingerprints = new Set(roots.map((r) => r.fingerprint256));

  for (const cert of certs) {
    const validFrom = parseCertBoundaryMs(cert, 'from');
    const validTo = parseCertBoundaryMs(cert, 'to');
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || nowMs < validFrom || nowMs > validTo) {
      throw new AskVerificationError('cert_expired', 'Certificate in chain is expired or not yet valid.');
    }
  }

  const leaf = certs[0];
  if (leaf.checkHost(EXPECTED_SAN_HOST) !== EXPECTED_SAN_HOST) {
    throw new AskVerificationError('invalid_san', `Leaf certificate missing SAN ${EXPECTED_SAN_HOST}.`);
  }

  for (let i = 0; i < certs.length - 1; i++) {
    const child = certs[i];
    const issuer = certs[i + 1];
    if (!issuer.ca) {
      throw new AskVerificationError('invalid_issuer', 'Intermediate certificate lacks CA basic constraint.');
    }
    if (!child.checkIssued(issuer) || !child.verify(issuer.publicKey)) {
      throw new AskVerificationError('invalid_chain_signature', 'Certificate chain signature check failed.');
    }
  }

  const top = certs[certs.length - 1];
  let anchored = false;
  if (top.ca && rootFingerprints.has(top.fingerprint256)) {
    anchored = true;
  } else {
    for (const root of roots) {
      if (!root.ca) continue;
      if (nowMs < parseCertBoundaryMs(root, 'from') || nowMs > parseCertBoundaryMs(root, 'to')) continue;
      if (top.checkIssued(root) && top.verify(root.publicKey)) {
        anchored = true;
        break;
      }
    }
  }
  if (!anchored) {
    throw new AskVerificationError('untrusted_root', 'Certificate chain does not terminate at a trusted root CA.');
  }

  return {
    publicKey: leaf.publicKey,
    validToMs: parseCertBoundaryMs(leaf, 'to'),
    fingerprint256: leaf.fingerprint256,
  };
}

/**
 * Default bounded cert fetcher using global fetch (works in Node 22/24 and Cloudflare Workers).
 * @param {URL} parsedUrl
 */
async function defaultFetchCertChain(parsedUrl) {
  const res = await fetch(parsedUrl.toString(), {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new AskVerificationError('cert_fetch_failed', `Failed to fetch Alexa cert chain (${res.status}).`);
  }
  const text = await res.text();
  if (text.length > 64 * 1024) {
    throw new AskVerificationError('invalid_cert_chain', 'Certificate chain response exceeds size limit.');
  }
  return text;
}

/**
 * Create a bounded in-memory certificate cache.
 */
export function createCertCache() {
  /** @type {Map<string, { publicKey: import('node:crypto').KeyObject, expiresAt: number }>} */
  const cache = new Map();
  return {
    /** @param {string} url @param {number} nowMs */
    get(url, nowMs) {
      const entry = cache.get(url);
      if (!entry) return null;
      if (entry.expiresAt <= nowMs) {
        cache.delete(url);
        return null;
      }
      return entry.publicKey;
    },
    /** @param {string} url @param {import('node:crypto').KeyObject} publicKey @param {number} expiresAt */
    set(url, publicKey, expiresAt) {
      if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(url)) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(url, { publicKey, expiresAt });
    },
  };
}

/**
 * Verify an incoming ASK HTTPS request completely:
 * 1. SignatureCertChainUrl strict validation
 * 2. Signature-256 header present (no SHA-1 downgrade)
 * 3. request.timestamp within ±150 seconds
 * 4. applicationId in allowedSkillIds (fail closed if allowlist empty)
 * 5. Full X.509 cert chain validation anchored in trusted roots + leaf SAN echo-api.amazon.com
 * 6. RSA-SHA256 verification over exact raw body bytes
 *
 * @param {{
 *   headers: Headers | Record<string, string | string[] | undefined>,
 *   rawBody: Uint8Array | Buffer,
 *   parsedBody: any,
 *   allowedSkillIds: readonly string[],
 *   nowMs?: number,
 *   fetchCertChain?: (url: URL) => Promise<string>,
 *   rootCerts?: readonly string[],
 *   certCache?: ReturnType<typeof createCertCache>
 * }} params
 */
export async function verifyAskRequest(params) {
  const nowMs = params.nowMs ?? Date.now();
  const allowed = (params.allowedSkillIds ?? []).filter((x) => typeof x === 'string' && x.length > 0);
  if (allowed.length === 0) {
    throw new AskVerificationError('no_skill_allowlist', 'Allowed ASK skill IDs are not configured.');
  }

  const parsedUrl = validateCertChainUrl(getHeader(params.headers, 'SignatureCertChainUrl'));
  const signature256 = getHeader(params.headers, 'Signature-256');
  if (!signature256 || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature256)) {
    throw new AskVerificationError('missing_signature', 'Missing or malformed Signature-256 header.');
  }

  const sysAppId = params.parsedBody?.context?.System?.application?.applicationId ?? null;
  const sesAppId = params.parsedBody?.session?.application?.applicationId ?? null;
  if (sysAppId && sesAppId && sysAppId !== sesAppId) {
    throw new AskVerificationError('skill_id_mismatch', 'Context and session applicationId disagree.');
  }
  const appId = sysAppId ?? sesAppId;
  if (!appId || !allowed.includes(appId)) {
    throw new AskVerificationError('invalid_skill_id', 'Request applicationId is not allowed.');
  }

  const tsStr = params.parsedBody?.request?.timestamp;
  if (typeof tsStr !== 'string') {
    throw new AskVerificationError('missing_timestamp', 'Missing request timestamp.');
  }
  const reqMs = Date.parse(tsStr);
  if (!Number.isFinite(reqMs) || Math.abs(nowMs - reqMs) > ASK_TIMESTAMP_TOLERANCE_MS) {
    throw new AskVerificationError('stale_timestamp', 'Request timestamp outside 150-second tolerance.');
  }

  const cacheKey = parsedUrl.toString();
  let publicKey = params.certCache?.get(cacheKey, nowMs) ?? null;
  if (!publicKey) {
    const fetchFn = params.fetchCertChain ?? defaultFetchCertChain;
    const pemText = await fetchFn(parsedUrl);
    const verified = verifyCertChain(pemText, { nowMs, rootCerts: params.rootCerts });
    publicKey = verified.publicKey;
    const expiresAt = Math.min(verified.validToMs, nowMs + CERT_CACHE_TTL_MS);
    params.certCache?.set(cacheKey, publicKey, expiresAt);
  }

  const rawBuf = Buffer.isBuffer(params.rawBody) ? params.rawBody : Buffer.from(params.rawBody);
  const sigBuf = Buffer.from(signature256, 'base64');
  if (sigBuf.length === 0) {
    throw new AskVerificationError('invalid_signature', 'Empty Signature-256 value.');
  }

  const verifier = createVerify('RSA-SHA256');
  verifier.update(rawBuf);
  verifier.end();
  if (!verifier.verify(publicKey, sigBuf)) {
    throw new AskVerificationError('invalid_signature', 'Signature-256 verification failed.');
  }

  return { applicationId: appId, certUrl: cacheKey, verifiedAt: nowMs };
}
