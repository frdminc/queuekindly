// @ts-check
// Portable Web-standard Fetch API router shared by Node.js HTTP server and Cloudflare Workers.
import { randomUUID } from 'node:crypto';
import {
  buildAudioKey,
  detectAudioFormat,
  isEchoPlayableAudioMime,
  MAX_AUDIO_BYTES,
} from './audio-store.mjs';
import { createDomain, DomainError } from './domain.mjs';
import { DEFAULT_DISPLAY_NAME, extractOAuthInfo, handleAskEnvelope } from './ask-handler.mjs';
import { AskVerificationError, createCertCache, verifyAskRequest } from './ask-verify.mjs';
import { SCHEMA_VERSION } from './schema.mjs';
import {
  AUDIO_URL_TTL_SEC,
  signAudioAccess,
  timingSafeEqualStr,
  verifyAudioAccess,
} from './crypto-utils.mjs';
import {
  APP_CSS,
  APP_JS,
  renderAppPage,
  renderLoginPage,
  renderOAuthConsentPage,
  renderPrivacyPage,
  renderTermsPage,
} from './web-ui.mjs';

export const DEFAULT_SOURCE_URL = 'https://github.com/frdminc/queuekindly';
export const MAX_BODY_BYTES = 64 * 1024;
const SESSION_COOKIE = 'qk_session';

const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
});

/**
 * Parse Cookie header into a map.
 * @param {string | null} header
 */
function parseCookies(header) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

/**
 * Validate a relative redirect path so open redirects are impossible.
 * @param {string | null | undefined} nextPath
 */
function safeRelativePath(nextPath) {
  if (typeof nextPath !== 'string' || !nextPath.startsWith('/') || nextPath.startsWith('//')) {
    return '/';
  }
  if (nextPath.includes('\\') || /[\x00-\x1f\x7f]/.test(nextPath)) {
    return '/';
  }
  return nextPath;
}

/**
 * Build a JSON Response with security headers and no-store caching.
 * @param {number} status
 * @param {any} data
 * @param {Record<string, string>} [extraHeaders]
 */
function jsonRes(status, data, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

/**
 * Build an HTML Response with strict CSP.
 * @param {number} status
 * @param {string} html
 * @param {Record<string, string>} [extraHeaders]
 */
function htmlRes(status, html, extraHeaders = {}) {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

/**
 * Read request body bounded to maxBytes.
 * @param {Request} request
 * @param {number} [maxBytes=MAX_BODY_BYTES]
 */
async function readBoundedBytes(request, maxBytes = MAX_BODY_BYTES) {
  const lenHeader = request.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > maxBytes) {
    throw new DomainError('payload_too_large', 'Request body too large.', 413);
  }
  if (!request.body || typeof request.body.getReader !== 'function') {
    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new DomainError('payload_too_large', 'Request body too large.', 413);
    }
    return buf;
  }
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
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Parse a JSON request body strictly, mapping syntax errors to HTTP 400.
 * @param {Uint8Array} rawBytes
 */
function parseJsonBody(rawBytes) {
  const text = Buffer.from(rawBytes).toString('utf8');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new DomainError('invalid_json', 'Malformed JSON body.', 400);
  }
}

/**
 * Scope and validate optional web Idempotency-Key header.
 * @param {string | null} rawKey
 * @param {string} pathname
 */
function scopedIdempotencyKey(rawKey, pathname) {
  if (rawKey === null) return null;
  const trimmed = rawKey.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new DomainError('invalid_idempotency_key', 'Idempotency-Key must be 1-128 characters.', 400);
  }
  return `web:${pathname}:${trimmed}`;
}

/**
 * Serve audio bytes with single-range HTTP 206 support (GET & HEAD, no-store, nosniff).
 * @param {Uint8Array} bytes
 * @param {string} contentType
 * @param {Request} request
 */
function serveAudioResponse(bytes, contentType, request) {
  const total = bytes.byteLength;
  const isHead = request.method.toUpperCase() === 'HEAD';
  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  };
  const rangeHeader = request.headers.get('range');
  if (!rangeHeader) {
    return new Response(isHead ? null : bytes, {
      status: 200,
      headers: {
        ...baseHeaders,
        'Content-Length': String(total),
      },
    });
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!m || (m[1] === '' && m[2] === '')) {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` },
    });
  }
  let start = 0;
  let end = total - 1;
  if (m[1] === '') {
    const suffixLen = Number(m[2]);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` },
      });
    }
    start = Math.max(0, total - suffixLen);
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? total - 1 : Number(m[2]);
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= total || end < start) {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` },
    });
  }
  end = Math.min(end, total - 1);
  const slice = bytes.subarray(start, end + 1);
  return new Response(isHead ? null : slice, {
    status: 206,
    headers: {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(slice.byteLength),
    },
  });
}

/**
 * Decode an optional URI-encoded header value safely.
 * @param {string | null} raw
 */
function decodeHeaderText(raw) {
  if (raw === null || raw === '') return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new DomainError('invalid_header', 'Malformed encoded header value.', 400);
  }
}

/**
 * Create a Fetch-standard request handler over a SqlStore.
 * @param {{
 *   store: import('./store-sqlite.mjs').SqlStore,
 *   audioStore?: import('./audio-store.mjs').AudioStore | null,
 *   config?: {
 *     displayName?: string,
 *     allowedSkillIds?: readonly string[],
 *     oauthClients?: ReadonlyArray<{ clientId: string, clientSecret: string, redirectUris: readonly string[] }>,
 *     cookieSecure?: boolean,
 *     sourceUrl?: string,
 *     operatorName?: string,
 *     privacyContact?: string,
 *     audioSigningSecret?: string,
 *     publicOrigin?: string,
 *   },
 *   askVerifierOpts?: {
 *     fetchCertChain?: (url: URL) => Promise<string>,
 *     rootCerts?: readonly string[],
 *     certCache?: ReturnType<typeof createCertCache>,
 *   },
 *   now?: () => number,
 *   onOutboxEnqueued?: () => void | Promise<void>,
 * }} opts
 */
export function createAppHandler(opts) {
  const store = opts.store;
  const audioStore = opts.audioStore ?? null;
  const now = opts.now ?? (() => Date.now());
  const domain = createDomain(store, { now });
  const cfg = opts.config ?? {};
  const displayName = cfg.displayName || DEFAULT_DISPLAY_NAME;
  const allowedSkillIds = cfg.allowedSkillIds ?? [];
  const oauthClients = new Map((cfg.oauthClients ?? []).map((c) => [c.clientId, c]));
  const cookieSecure = cfg.cookieSecure !== false;
  const sourceUrl = cfg.sourceUrl || DEFAULT_SOURCE_URL;
  const operatorName = typeof cfg.operatorName === 'string' ? cfg.operatorName : '';
  const privacyContact = typeof cfg.privacyContact === 'string' ? cfg.privacyContact : '';
  const audioSigningSecret = typeof cfg.audioSigningSecret === 'string' ? cfg.audioSigningSecret : '';
  const publicOrigin = typeof cfg.publicOrigin === 'string' ? cfg.publicOrigin.trim().replace(/\/+$/, '') : '';
  const certCache = opts.askVerifierOpts?.certCache ?? createCertCache();

  /** @param {Request} request */
  function getWebSession(request) {
    const cookies = parseCookies(request.headers.get('cookie'));
    return domain.authenticateWebSession(cookies[SESSION_COOKIE]);
  }

  /** @param {string} token @param {number} maxAgeSeconds */
  function sessionCookieHeader(token, maxAgeSeconds) {
    const secure = cookieSecure ? '; Secure' : '';
    return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secure}`;
  }

  /** @param {Request} request @param {Record<string, string>} formFields */
  function checkCsrf(request, session, formFields = {}) {
    const supplied = request.headers.get('x-csrf-token') ?? formFields.csrf ?? '';
    if (!supplied || !timingSafeEqualStr(supplied, session.csrfToken)) {
      throw new DomainError('invalid_csrf', 'Invalid or missing CSRF token.', 403);
    }
  }

  /** @param {string} clientId @param {string | null} clientSecret */
  function resolveOAuthClient(request, clientId, clientSecret) {
    let cid = clientId;
    let secret = clientSecret ?? '';
    const auth = request.headers.get('authorization');
    if (auth && auth.toLowerCase().startsWith('basic ')) {
      const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
      const sep = decoded.indexOf(':');
      if (sep > 0) {
        cid = decodeURIComponent(decoded.slice(0, sep));
        secret = decodeURIComponent(decoded.slice(sep + 1));
      }
    }
    const client = cid ? oauthClients.get(cid) : undefined;
    if (!client || !timingSafeEqualStr(secret, client.clientSecret)) {
      return null;
    }
    return client;
  }

  /** @param {any} msg */
  function withEchoFlag(msg) {
    return {
      ...msg,
      echoPlayable: msg.kind === 'voice_memo' ? isEchoPlayableAudioMime(msg.audioMime) : null,
    };
  }

  /** @param {string} principalId */
  function buildClientState(principalId) {
    const principal = domain.getPrincipal(principalId);
    const draft = domain.getDraft(principalId);
    return {
      principal,
      contacts: domain.listContacts(principalId),
      indicator: domain.getIndicatorState(principalId),
      pendingInbox: domain.getInbox(principalId).map(withEchoFlag),
      history: domain.getHistory(principalId, 50).map(withEchoFlag),
      draft: draft
        ? {
            id: draft.id,
            revision: draft.revision,
            nonce: draft.nonce,
            recipientId: draft.recipientId,
            recipientIds: draft.recipientIds,
            recipientLabels: draft.recipientLabels,
            recipientLabel: draft.recipientLabel,
            text: draft.text,
            kind: draft.kind,
            audioMime: draft.audioMime,
            audioDurationMs: draft.audioDurationMs,
            echoPlayable: draft.kind === 'voice_memo' ? isEchoPlayableAudioMime(draft.audioMime) : null,
            urgent: draft.urgent,
            confirmedUntil: draft.confirmedUntil,
            confirmationActive: draft.confirmedUntil > now(),
          }
        : null,
    };
  }

  /**
   * Build a short-lived HTTPS:443 signed URL for Echo AudioPlayer streaming.
   * @param {string} fallbackOrigin
   */
  function makeAudioUrlBuilder(fallbackOrigin) {
    const origin = (publicOrigin || fallbackOrigin).replace(/\/+$/, '');
    return (/** @type {any} */ msg) => {
      if (!audioStore || audioSigningSecret.length < 16) return null;
      if (!origin.startsWith('https://')) return null;
      if (!msg?.audioKey || !isEchoPlayableAudioMime(msg.audioMime)) return null;
      const exp = Math.floor(now() / 1000) + AUDIO_URL_TTL_SEC;
      const sig = signAudioAccess({
        messageId: msg.id,
        principalId: msg.toId,
        audioKey: msg.audioKey,
        expiresAtSec: exp,
        secret: audioSigningSecret,
      });
      return `${origin}/media/audio/${encodeURIComponent(msg.id)}?exp=${exp}&sig=${encodeURIComponent(sig)}`;
    };
  }

  /** @param {string | null} audioKey */
  async function deleteIfUnreferenced(audioKey) {
    if (!audioStore || !audioKey) return;
    if (domain.isAudioKeyReferenced(audioKey)) return;
    try {
      await audioStore.delete(audioKey);
      domain.markAudioCleanupDone(audioKey);
    } catch (err) {
      domain.enqueueAudioCleanup(audioKey, 'retry');
      domain.recordAudioCleanupFailure(audioKey, err);
    }
  }

  /**
   * Handle an incoming Web Fetch Request.
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async function handleRequest(request) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const pathname = url.pathname;

    try {
      // Health (process alive only; no DB query)
      if (method === 'GET' && pathname === '/healthz') {
        return jsonRes(200, { ok: true, service: 'queuekindly' });
      }

      // Readiness (verifies transactional database access + schema version)
      if (method === 'GET' && pathname === '/readyz') {
        try {
          const row = store.get(`SELECT value FROM schema_meta WHERE key = 'schema_version'`);
          if (!row || Number(row.value) !== SCHEMA_VERSION) {
            return jsonRes(503, { ok: false, error: 'schema_mismatch' });
          }
          return jsonRes(200, { ok: true, schemaVersion: SCHEMA_VERSION, store: store.kind });
        } catch {
          return jsonRes(503, { ok: false, error: 'db_unavailable' });
        }
      }

      // Same-origin static assets (zero external CDN requests)
      if (method === 'GET' && pathname === '/app.css') {
        return new Response(APP_CSS, {
          status: 200,
          headers: {
            'Content-Type': 'text/css; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            ...SECURITY_HEADERS,
          },
        });
      }
      if (method === 'GET' && pathname === '/app.js') {
        return new Response(APP_JS, {
          status: 200,
          headers: {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            ...SECURITY_HEADERS,
          },
        });
      }

      // Public privacy & terms pages (ASK Distribution / Validation prerequisites)
      if (method === 'GET' && pathname === '/privacy') {
        return htmlRes(200, renderPrivacyPage({ displayName, sourceUrl, operatorName, privacyContact }));
      }
      if (method === 'GET' && pathname === '/terms') {
        return htmlRes(200, renderTermsPage({ displayName, sourceUrl, operatorName, privacyContact }));
      }

      // Short-lived HMAC-signed HTTPS:443 voice-memo streaming endpoint for Echo AudioPlayer
      const mediaMatch = pathname.match(/^\/media\/audio\/([^/]+)$/);
      if ((method === 'GET' || method === 'HEAD') && mediaMatch) {
        if (!audioStore || audioSigningSecret.length < 16) {
          return jsonRes(403, { error: 'forbidden' });
        }
        const messageId = decodeURIComponent(mediaMatch[1]);
        const expRaw = url.searchParams.get('exp');
        const sig = url.searchParams.get('sig');
        const exp = expRaw !== null && /^\d+$/.test(expRaw) ? Number(expRaw) : NaN;
        const msg = domain.getRecipientMessageById(messageId);
        if (!msg || msg.kind !== 'voice_memo' || !msg.audioKey) {
          return jsonRes(403, { error: 'forbidden' });
        }
        const ok = verifyAudioAccess({
          messageId: msg.id,
          principalId: msg.toId,
          audioKey: msg.audioKey,
          expiresAtSec: exp,
          sig,
          secret: audioSigningSecret,
          nowMs: now(),
        });
        if (!ok) {
          return jsonRes(403, { error: 'forbidden' });
        }
        const stored = await audioStore.get(msg.audioKey);
        if (!stored) {
          return jsonRes(404, { error: 'not_found' });
        }
        return serveAudioResponse(stored.bytes, msg.audioMime || stored.contentType, request);
      }

      // Official ASK HTTPS skill endpoint (strict signature + cert chain + timestamp + skill ID check)
      if (method === 'POST' && pathname === '/alexa') {
        const rawBytes = await readBoundedBytes(request);
        let parsedBody;
        try {
          parsedBody = JSON.parse(Buffer.from(rawBytes).toString('utf8'));
        } catch {
          return jsonRes(400, { error: 'invalid_json' });
        }
        await verifyAskRequest({
          headers: request.headers,
          rawBody: rawBytes,
          parsedBody,
          allowedSkillIds,
          nowMs: now(),
          fetchCertChain: opts.askVerifierOpts?.fetchCertChain,
          rootCerts: opts.askVerifierOpts?.rootCerts,
          certCache,
        });
        const askPrincipal = domain.authenticateOAuthToken(extractOAuthInfo(parsedBody).token);
        const oldAudioKey = askPrincipal ? (domain.getDraft(askPrincipal.id)?.audioKey ?? null) : null;
        const askResponse = handleAskEnvelope(domain, parsedBody, {
          displayName,
          buildAudioUrl: makeAudioUrlBuilder(url.origin),
        });
        if (oldAudioKey) {
          await deleteIfUnreferenced(oldAudioKey);
        }
        if (opts.onOutboxEnqueued) {
          await opts.onOutboxEnqueued();
        }
        return jsonRes(200, askResponse);
      }

      // Login
      if (method === 'GET' && pathname === '/login') {
        const nextPath = safeRelativePath(url.searchParams.get('next'));
        return htmlRes(200, renderLoginPage({ displayName, nextPath, sourceUrl }));
      }

      if (method === 'POST' && pathname === '/login') {
        const rawBytes = await readBoundedBytes(request);
        const params = new URLSearchParams(Buffer.from(rawBytes).toString('utf8'));
        const handle = params.get('handle') ?? '';
        const password = params.get('password') ?? '';
        const nextPath = safeRelativePath(params.get('next'));
        const principal = domain.authenticatePassword(handle, password);
        if (!principal) {
          return htmlRes(
            401,
            renderLoginPage({
              displayName,
              nextPath,
              sourceUrl,
              error: 'Invalid handle or password.',
            }),
          );
        }
        const session = domain.createWebSession(principal.id);
        return new Response(null, {
          status: 303,
          headers: {
            Location: nextPath,
            'Set-Cookie': sessionCookieHeader(session.token, 7 * 24 * 60 * 60),
            ...SECURITY_HEADERS,
          },
        });
      }

      if (method === 'POST' && pathname === '/logout') {
        const session = getWebSession(request);
        if (session) {
          const rawBytes = await readBoundedBytes(request);
          const params = new URLSearchParams(Buffer.from(rawBytes).toString('utf8'));
          checkCsrf(request, session, { csrf: params.get('csrf') ?? '' });
          const cookies = parseCookies(request.headers.get('cookie'));
          domain.revokeWebSession(cookies[SESSION_COOKIE]);
        }
        return new Response(null, {
          status: 303,
          headers: {
            Location: '/login',
            'Set-Cookie': sessionCookieHeader('', 0),
            ...SECURITY_HEADERS,
          },
        });
      }

      // OAuth 2.0 Authorization Code Grant (Amazon Household per-account linking)
      if (pathname === '/oauth/authorize' && (method === 'GET' || method === 'POST')) {
        let params;
        if (method === 'GET') {
          params = url.searchParams;
        } else {
          const rawBytes = await readBoundedBytes(request);
          params = new URLSearchParams(Buffer.from(rawBytes).toString('utf8'));
        }
        const responseType = method === 'GET' ? url.searchParams.get('response_type') : (params.get('response_type') ?? 'code');
        const clientId = params.get('client_id') ?? '';
        const redirectUri = params.get('redirect_uri') ?? '';
        const state = params.get('state') ?? '';
        const scope = params.get('scope') ?? 'queuekindly';
        const codeChallenge = params.get('code_challenge') ?? '';
        const codeChallengeMethod = params.get('code_challenge_method') ?? '';

        const client = oauthClients.get(clientId);
        if (responseType !== 'code' || !client || !client.redirectUris.includes(redirectUri)) {
          return jsonRes(400, { error: 'invalid_client_or_redirect' });
        }

        const session = getWebSession(request);
        if (!session) {
          const returnTo = `${pathname}?${url.searchParams.toString()}`;
          return new Response(null, {
            status: 302,
            headers: {
              Location: `/login?next=${encodeURIComponent(returnTo)}`,
              ...SECURITY_HEADERS,
            },
          });
        }

        if (method === 'GET') {
          return htmlRes(
            200,
            renderOAuthConsentPage({
              displayName,
              principalDisplayName: session.principal.displayName,
              clientId,
              redirectUri,
              state,
              scope,
              codeChallenge,
              codeChallengeMethod,
              csrfToken: session.csrfToken,
              sourceUrl,
            }),
          );
        }

        checkCsrf(request, session, { csrf: params.get('csrf') ?? '' });
        const redirectTarget = new URL(redirectUri);
        if (params.get('decision') !== 'allow') {
          redirectTarget.searchParams.set('error', 'access_denied');
          if (state) redirectTarget.searchParams.set('state', state);
          return new Response(null, {
            status: 302,
            headers: { Location: redirectTarget.toString(), ...SECURITY_HEADERS },
          });
        }
        const code = domain.createOAuthCode({
          principalId: session.principal.id,
          clientId,
          redirectUri,
          scope,
          codeChallenge: codeChallenge || null,
          codeChallengeMethod: codeChallengeMethod || null,
        });
        redirectTarget.searchParams.set('code', code);
        if (state) redirectTarget.searchParams.set('state', state);
        return new Response(null, {
          status: 302,
          headers: { Location: redirectTarget.toString(), ...SECURITY_HEADERS },
        });
      }

      if (method === 'POST' && pathname === '/oauth/token') {
        const rawBytes = await readBoundedBytes(request);
        const contentType = request.headers.get('content-type') ?? '';
        /** @type {Record<string, string>} */
        let fields = {};
        if (contentType.includes('application/json')) {
          fields = parseJsonBody(rawBytes);
        } else {
          const sp = new URLSearchParams(Buffer.from(rawBytes).toString('utf8'));
          for (const [k, v] of sp.entries()) fields[k] = v;
        }
        const client = resolveOAuthClient(request, fields.client_id ?? '', fields.client_secret ?? '');
        if (!client) {
          return jsonRes(401, { error: 'invalid_client' });
        }
        if (fields.grant_type === 'authorization_code') {
          const token = domain.exchangeOAuthCode({
            code: fields.code ?? '',
            clientId: client.clientId,
            redirectUri: fields.redirect_uri ?? '',
            codeVerifier: fields.code_verifier ?? null,
          });
          return jsonRes(200, token);
        }
        if (fields.grant_type === 'refresh_token') {
          const token = domain.refreshOAuthToken({
            refreshToken: fields.refresh_token ?? '',
            clientId: client.clientId,
          });
          return jsonRes(200, token);
        }
        return jsonRes(400, { error: 'unsupported_grant_type' });
      }

      // Main Silk/web UI
      if (method === 'GET' && pathname === '/') {
        const session = getWebSession(request);
        if (!session) {
          return new Response(null, {
            status: 302,
            headers: { Location: '/login', ...SECURITY_HEADERS },
          });
        }
        return htmlRes(
          200,
          renderAppPage({
            displayName,
            principalDisplayName: session.principal.displayName,
            csrfToken: session.csrfToken,
            sourceUrl,
          }),
        );
      }

      // Authenticated JSON API
      if (pathname.startsWith('/api/')) {
        const session = getWebSession(request);
        if (!session) return jsonRes(401, { error: 'unauthorized' });
        const pid = session.principal.id;

        if (method === 'GET' && pathname === '/api/state') {
          return jsonRes(200, buildClientState(pid));
        }

        if (method === 'GET' && pathname === '/api/export') {
          return jsonRes(200, domain.exportUserData(pid), {
            'Content-Disposition': 'attachment; filename="queuekindly-export.json"',
          });
        }

        // Session-authenticated preview of own voice-memo draft (never acknowledges)
        if ((method === 'GET' || method === 'HEAD') && pathname === '/api/drafts/audio') {
          if (!audioStore) return jsonRes(404, { error: 'not_found' });
          const draft = domain.getDraft(pid);
          if (!draft || draft.kind !== 'voice_memo' || !draft.audioKey) {
            return jsonRes(404, { error: 'not_found' });
          }
          const stored = await audioStore.get(draft.audioKey);
          if (!stored) return jsonRes(404, { error: 'not_found' });
          return serveAudioResponse(stored.bytes, draft.audioMime || stored.contentType, request);
        }

        // Session-authenticated voice-memo playback for recipient or sender (never acknowledges)
        const msgAudioMatch = pathname.match(/^\/api\/messages\/([^/]+)\/audio$/);
        if ((method === 'GET' || method === 'HEAD') && msgAudioMatch) {
          if (!audioStore) return jsonRes(404, { error: 'not_found' });
          const messageId = decodeURIComponent(msgAudioMatch[1]);
          const msg = domain.getMessageForPrincipal(pid, messageId);
          if (!msg || msg.kind !== 'voice_memo' || !msg.audioKey) {
            return jsonRes(404, { error: 'not_found' });
          }
          const stored = await audioStore.get(msg.audioKey);
          if (!stored) return jsonRes(404, { error: 'not_found' });
          return serveAudioResponse(stored.bytes, msg.audioMime || stored.contentType, request);
        }

        // All mutating API routes require CSRF validation.
        checkCsrf(request, session);

        const idemKey = scopedIdempotencyKey(request.headers.get('idempotency-key'), pathname);
        if (idemKey) {
          const cached = domain.getReceipt(pid, idemKey);
          if (cached) return jsonRes(200, cached);
        }

        if (method === 'POST' && pathname === '/api/drafts/voice-memo') {
          if (!audioStore) {
            return jsonRes(503, { error: 'Voice-memo storage is not configured.', code: 'audio_unconfigured' });
          }
          const rawBytes = await readBoundedBytes(request, MAX_AUDIO_BYTES);
          const fmt = detectAudioFormat(rawBytes);
          if (!fmt) {
            return jsonRes(415, {
              error: 'Unsupported audio format. Upload MP3, M4A/MP4, WebM, Ogg, or WAV (12 B - 2 MiB).',
              code: 'unsupported_audio_format',
            });
          }
          const recipientId = request.headers.get('x-qk-recipient-id') || undefined;
          const urgentRaw = (request.headers.get('x-qk-urgent') || '').toLowerCase();
          const urgent = urgentRaw === '1' || urgentRaw === 'true';
          const durRaw = request.headers.get('x-qk-duration-ms');
          const caption = decodeHeaderText(request.headers.get('x-qk-caption'));
          const transcriptRaw = decodeHeaderText(request.headers.get('x-qk-transcript'));
          const oldAudioKey = domain.getDraft(pid)?.audioKey ?? null;
          const newAudioKey = buildAudioKey(pid, randomUUID(), fmt.ext);

          await audioStore.put(newAudioKey, rawBytes, { contentType: fmt.mime });
          let draft;
          try {
            draft = domain.saveDraft(pid, {
              kind: 'voice_memo',
              audioKey: newAudioKey,
              audioMime: fmt.mime,
              audioDurationMs: durRaw !== null && durRaw !== '' ? Number(durRaw) : null,
              transcript: transcriptRaw || null,
              text: caption,
              recipientId,
              urgent,
              mode: 'web',
            });
          } catch (err) {
            try {
              await audioStore.delete(newAudioKey);
            } catch (cleanupErr) {
              domain.enqueueAudioCleanup(newAudioKey, 'upload_rollback');
              domain.recordAudioCleanupFailure(newAudioKey, cleanupErr);
            }
            throw err;
          }
          if (oldAudioKey && oldAudioKey !== newAudioKey) {
            await deleteIfUnreferenced(oldAudioKey);
          }
          return jsonRes(200, { draft, echoPlayable: fmt.echoPlayable });
        }

        if (method === 'POST' && pathname === '/api/drafts/review') {
          const rawBytes = await readBoundedBytes(request);
          const body = parseJsonBody(rawBytes);
          const oldAudioKey = domain.getDraft(pid)?.audioKey ?? null;
          const draft = domain.saveDraft(pid, {
            text: body.text,
            recipientId: body.recipientId || undefined,
            recipientIds: Array.isArray(body.recipientIds) ? body.recipientIds : undefined,
            urgent: Boolean(body.urgent),
            mode: 'web',
          });
          await deleteIfUnreferenced(oldAudioKey);
          return jsonRes(200, { draft });
        }

        if (method === 'POST' && pathname === '/api/drafts/deliver') {
          const rawBytes = await readBoundedBytes(request);
          const body = parseJsonBody(rawBytes);
          const result = domain.deliverDraft(pid, {
            mode: 'web',
            draftId: body.draftId,
            revision: Number(body.revision),
            nonce: body.nonce,
          });
          if (idemKey && result.status === 'sent') {
            domain.saveReceipt(pid, idemKey, result);
          }
          if (result.status === 'sent' && opts.onOutboxEnqueued) {
            await opts.onOutboxEnqueued();
          }
          return jsonRes(result.status === 'urgent_rate_limited' ? 429 : 200, result);
        }

        if (method === 'POST' && pathname === '/api/drafts/rereview') {
          const draft = domain.reviewExistingDraft(pid, { mode: 'web' });
          if (!draft) {
            return jsonRes(404, { error: 'No saved draft to review.', code: 'no_draft' });
          }
          return jsonRes(200, {
            draft: {
              ...draft,
              echoPlayable: draft.kind === 'voice_memo' ? isEchoPlayableAudioMime(draft.audioMime) : null,
              confirmationActive: draft.confirmedUntil > now(),
            },
          });
        }

        if (method === 'POST' && pathname === '/api/drafts/disarm') {
          domain.invalidateConfirmation(pid);
          return jsonRes(200, { ok: true, draft: domain.getDraft(pid) });
        }

        if (method === 'POST' && pathname === '/api/drafts/cancel') {
          const oldAudioKey = domain.getDraft(pid)?.audioKey ?? null;
          domain.discardDraft(pid);
          await deleteIfUnreferenced(oldAudioKey);
          return jsonRes(200, { ok: true });
        }

        const ackMatch = pathname.match(/^\/api\/messages\/([^/]+)\/ack$/);
        if (method === 'POST' && ackMatch) {
          const messageId = decodeURIComponent(ackMatch[1]);
          const result = domain.acknowledgeMessageById(pid, messageId);
          if (idemKey && result.status === 'acknowledged') {
            domain.saveReceipt(pid, idemKey, result);
          }
          if (result.status === 'acknowledged' && opts.onOutboxEnqueued) {
            await opts.onOutboxEnqueued();
          }
          return jsonRes(result.status === 'not_found' ? 404 : 200, result);
        }

        if (method === 'POST' && pathname === '/api/settings') {
          const rawBytes = await readBoundedBytes(request);
          const body = parseJsonBody(rawBytes);
          const result = domain.setSettings(pid, {
            focusMode: body.focusMode,
            urgentOptIn: body.urgentOptIn,
            urgentMaxPerHour: body.urgentMaxPerHour,
            requireTouchConfirm: body.requireTouchConfirm,
            defaultRecipientId: body.defaultRecipientId,
          });
          if (opts.onOutboxEnqueued) {
            await opts.onOutboxEnqueued();
          }
          return jsonRes(200, result);
        }

        if (method === 'POST' && pathname === '/api/alexa/revoke') {
          const revoked = domain.revokeAlexaAccess(pid);
          return jsonRes(200, { ok: true, ...revoked });
        }

        return jsonRes(404, { error: 'not_found' });
      }

      return jsonRes(404, { error: 'not_found' });
    } catch (err) {
      if (err instanceof AskVerificationError) {
        return jsonRes(400, { error: err.code });
      }
      if (err instanceof DomainError) {
        return jsonRes(err.status, { error: err.message, code: err.code });
      }
      return jsonRes(500, { error: 'internal_error' });
    }
  }

  return { domain, handleRequest };
}
