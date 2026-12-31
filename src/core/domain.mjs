// @ts-check
// Core transactional domain logic for QueueKindly (Node.js + Cloudflare DO portable).
import { randomUUID } from 'node:crypto';
import {
  MAX_AUDIO_DURATION_MS,
  MIN_AUDIO_DURATION_MS,
  SUPPORTED_AUDIO_MIMES,
  validateAudioKey,
} from './audio-store.mjs';
import {
  generateToken,
  hashPassword,
  pkceS256,
  safeErrorMessage,
  sha256Hex,
  timingSafeEqualStr,
  verifyPassword,
} from './crypto-utils.mjs';

export const CONFIRMATION_TTL_MS = 30_000;
export const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
export const OAUTH_CODE_TTL_MS = 5 * 60 * 1000;
export const OAUTH_ACCESS_TTL_MS = 60 * 60 * 1000;
export const OAUTH_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const WEB_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const URGENT_WINDOW_MS = 60 * 60 * 1000;
export const ACK_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_MESSAGE_LEN = 500;
let cachedDummyPasswordHash = null;
function getDummyPasswordHash() {
  if (!cachedDummyPasswordHash) {
    cachedDummyPasswordHash = hashPassword('queuekindly-dummy-timing-equalizer');
  }
  return cachedDummyPasswordHash;
}

export class DomainError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {number} [status=400]
   */
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Validate and normalize a note body (1..500 chars, no ASCII control characters).
 * @param {unknown} input
 * @returns {string | null}
 */
export function validateMessageText(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > MAX_MESSAGE_LEN) return null;
  if (/[\x00-\x1f\x7f]/u.test(trimmed)) return null;
  return trimmed;
}

/**
 * Validate an optional caption on a voice memo (empty string allowed).
 * @param {unknown} input
 * @returns {string}
 */
export function validateOptionalCaption(input) {
  if (input === null || input === undefined || String(input).trim() === '') return '';
  const clean = validateMessageText(input);
  if (!clean) {
    throw new DomainError('invalid_text', 'Caption must be 1-500 characters without control characters.');
  }
  return clean;
}

/**
 * Validate an optional transcript on a voice memo (1..2000 chars, no ASCII control chars).
 * @param {unknown} input
 * @returns {string | null}
 */
export function validateOptionalTranscript(input) {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'string') {
    throw new DomainError('invalid_transcript', 'Transcript must be a string.');
  }
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2000 || /[\x00-\x1f\x7f]/u.test(trimmed)) {
    throw new DomainError('invalid_transcript', 'Transcript must be 1-2000 characters without control characters.');
  }
  return trimmed;
}

/**
 * Validate an optional audio duration in milliseconds.
 * @param {unknown} input
 * @returns {number | null}
 */
export function validateOptionalDurationMs(input) {
  if (input === null || input === undefined || input === '') return null;
  const n = Number(input);
  if (!Number.isInteger(n) || n < MIN_AUDIO_DURATION_MS || n > MAX_AUDIO_DURATION_MS) {
    throw new DomainError(
      'invalid_duration',
      `Audio duration must be an integer between ${MIN_AUDIO_DURATION_MS} and ${MAX_AUDIO_DURATION_MS} ms.`,
    );
  }
  return n;
}

/**
 * Validate a login handle (lowercase ASCII slug).
 * @param {unknown} input
 * @returns {string | null}
 */
export function validateHandle(input) {
  if (typeof input !== 'string') return null;
  const h = input.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/.test(h)) return null;
  return h;
}

/**
 * Escape text safely for SSML/XML/HTML.
 * @param {unknown} text
 */
export function escapeXml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Format an exact read-back sentence without doubling trailing punctuation.
 * @param {string} recipientLabel
 * @param {string} body
 */
export function formatReadBack(recipientLabel, body) {
  const cleanBody = body.trim();
  const suffix = /[.!?]$/.test(cleanBody) ? '' : '.';
  return `To ${recipientLabel}: ${cleanBody}${suffix} Deliver or cancel.`;
}

/**
 * Sanitize a principal DB row (never exposes password_hash).
 * @param {any} row
 */
function publicPrincipal(row) {
  if (!row) return null;
  return {
    id: row.id,
    handle: row.handle,
    displayName: row.display_name,
    defaultRecipientId: row.default_recipient_id ?? null,
    focusMode: row.focus_mode === 1,
    urgentOptIn: row.urgent_opt_in === 1,
    urgentMaxPerHour: Number(row.urgent_max_per_hour),
    requireTouchConfirm: row.require_touch_confirm === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Create the transactional domain service over a SqlStore.
 * @param {import('./store-sqlite.mjs').SqlStore} store
 * @param {{ now?: () => number }} [opts]
 */
export function createDomain(store, opts = {}) {
  const now = opts.now ?? (() => Date.now());

  /**
   * Enqueue an unreferenced audio blob key for durable deletion inside an active transaction.
   * @param {string | null | undefined} audioKey
   * @param {string} reason
   * @param {number} ts
   */
  function enqueueAudioCleanupRow(audioKey, reason, ts) {
    if (typeof audioKey !== 'string' || !audioKey) return false;
    const ref = store.get(
      `SELECT 1 AS ok FROM messages WHERE audio_key = ?
       UNION ALL
       SELECT 1 AS ok FROM drafts WHERE audio_key = ?
       LIMIT 1`,
      [audioKey, audioKey],
    );
    if (ref) return false;
    store.run(
      `INSERT INTO audio_cleanup_queue (audio_key, reason, attempts, last_error, queued_at, updated_at)
       VALUES (?, ?, 0, NULL, ?, ?)
       ON CONFLICT(audio_key) DO NOTHING`,
      [audioKey, String(reason || 'orphan').slice(0, 64), ts, ts],
    );
    return true;
  }

  /** @param {string} id */
  function getPrincipalRow(id) {
    return store.get(`SELECT * FROM principals WHERE id = ?`, [id]);
  }

  /** @param {string} principalId */
  function computeDesiredIndicator(principalId) {
    const p = getPrincipalRow(principalId);
    if (!p || p.focus_mode === 1) return 'off';
    const urgent = store.get(
      `SELECT 1 AS ok FROM messages WHERE to_id = ? AND acknowledged_at IS NULL AND urgent = 1 LIMIT 1`,
      [principalId],
    );
    if (urgent) return 'urgent';
    const anyUnread = store.get(
      `SELECT 1 AS ok FROM messages WHERE to_id = ? AND acknowledged_at IS NULL LIMIT 1`,
      [principalId],
    );
    return anyUnread ? 'yellow' : 'off';
  }

  /**
   * Reconcile desired indicator state and enqueue an outbox transition ONLY on change.
   * Supersedes stale unleased pending transitions so low-quota triggers (e.g. Voice Monkey)
   * are not wasted on rapid back-and-forth state flips while offline.
   * @param {string} principalId
   * @param {number} ts
   */
  function reconcileIndicator(principalId, ts) {
    const desired = computeDesiredIndicator(principalId);
    const current = store.get(`SELECT * FROM indicator_state WHERE principal_id = ?`, [principalId]);
    if (current && current.desired_state === desired) {
      return { changed: false, desired };
    }
    if (!current) {
      store.run(
        `INSERT INTO indicator_state (principal_id, desired_state, delivered_state, updated_at) VALUES (?, ?, 'off', ?)`,
        [principalId, desired, ts],
      );
      if (desired === 'off') {
        return { changed: false, desired };
      }
    } else {
      store.run(
        `UPDATE indicator_state SET desired_state = ?, updated_at = ? WHERE principal_id = ?`,
        [desired, ts, principalId],
      );
    }

    const inFlight = store.get(
      `SELECT id FROM indicator_outbox WHERE principal_id = ? AND status = 'pending' AND lease_until > ? LIMIT 1`,
      [principalId, ts],
    );
    store.run(
      `UPDATE indicator_outbox SET status = 'superseded', completed_at = ? WHERE principal_id = ? AND status = 'pending' AND lease_until <= ?`,
      [ts, principalId, ts],
    );

    const deliveredState = current ? current.delivered_state : 'off';
    const mismatchedTarget = store.get(
      `SELECT 1 AS ok FROM indicator_targets t
       LEFT JOIN indicator_target_state s ON s.target_id = t.id
       WHERE t.principal_id = ? AND t.enabled = 1 AND COALESCE(s.delivered_state, 'unknown') != ?
       LIMIT 1`,
      [principalId, desired],
    );
    if (!inFlight && deliveredState === desired && !mismatchedTarget) {
      return { changed: true, desired, enqueued: false };
    }

    const outboxId = randomUUID();
    store.run(
      `INSERT INTO indicator_outbox (id, principal_id, desired_state, status, attempts, max_attempts, next_attempt_at, lease_until, created_at)
       VALUES (?, ?, ?, 'pending', 0, 8, ?, 0, ?)`,
      [outboxId, principalId, desired, ts, ts],
    );
    return { changed: true, desired, enqueued: true, outboxId };
  }

  /**
   * @param {string} ownerId
   * @param {string} contactId
   */
  function getActiveContact(ownerId, contactId) {
    return store.get(
      `SELECT c.*, p.display_name AS contact_display_name, p.handle AS contact_handle
       FROM contacts c
       JOIN principals p ON p.id = c.contact_id
       WHERE c.owner_id = ? AND c.contact_id = ? AND c.status = 'active'`,
      [ownerId, contactId],
    );
  }

  /** @param {string} ownerId @param {string} contactId */
  function labelForContact(ownerId, contactId) {
    const c = getActiveContact(ownerId, contactId);
    if (c) return c.label || c.contact_display_name || c.contact_handle;
    const p = getPrincipalRow(contactId);
    return p ? p.display_name : 'Contact';
  }

  /**
   * Resolve draft recipients (multi-recipient household announce or single fallback).
   * @param {string} principalId
   * @param {string | null | undefined} fallbackRecipientId
   * @returns {string[]}
   */
  function getDraftRecipientIds(principalId, fallbackRecipientId) {
    const rows = store.all(
      `SELECT recipient_id FROM draft_recipients WHERE principal_id = ? ORDER BY recipient_id ASC`,
      [principalId],
    );
    if (rows.length > 0) return rows.map((r) => r.recipient_id);
    return fallbackRecipientId ? [fallbackRecipientId] : [];
  }

  return {
    now,
    computeDesiredIndicator,
    reconcileIndicator,

    /**
     * @param {{ id?: string, handle: string, displayName: string, password: string, focusMode?: boolean, urgentOptIn?: boolean, urgentMaxPerHour?: number, requireTouchConfirm?: boolean }} input
     */
    createPrincipal(input) {
      const handle = validateHandle(input.handle);
      if (!handle) throw new DomainError('invalid_handle', 'Handle must be 3-64 lowercase slug characters.');
      const displayName = validateMessageText(input.displayName);
      if (!displayName || displayName.length > 80) {
        throw new DomainError('invalid_display_name', 'Display name must be 1-80 characters.');
      }
      const passwordHash = hashPassword(input.password);
      const ts = now();
      const id = input.id ?? randomUUID();
      const maxPerHour = Math.min(20, Math.max(1, Number(input.urgentMaxPerHour ?? 2)));
      return store.transaction(() => {
        const exists = store.get(`SELECT id FROM principals WHERE handle = ?`, [handle]);
        if (exists) throw new DomainError('handle_taken', 'Handle is already registered.', 409);
        store.run(
          `INSERT INTO principals (id, handle, display_name, password_hash, default_recipient_id, focus_mode, urgent_opt_in, urgent_max_per_hour, require_touch_confirm, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            handle,
            displayName,
            passwordHash,
            input.focusMode ? 1 : 0,
            input.urgentOptIn ? 1 : 0,
            maxPerHour,
            input.requireTouchConfirm ? 1 : 0,
            ts,
            ts,
          ],
        );
        store.run(
          `INSERT OR IGNORE INTO indicator_state (principal_id, desired_state, delivered_state, updated_at) VALUES (?, 'off', 'off', ?)`,
          [id, ts],
        );
        return publicPrincipal(getPrincipalRow(id));
      });
    },

    /** @param {string} id */
    getPrincipal(id) {
      return publicPrincipal(getPrincipalRow(id));
    },

    /** @param {string} handle */
    getPrincipalByHandle(handle) {
      const h = validateHandle(handle);
      if (!h) return null;
      return publicPrincipal(store.get(`SELECT * FROM principals WHERE handle = ?`, [h]));
    },

    listPrincipals() {
      return store.all(`SELECT * FROM principals ORDER BY created_at ASC`).map(publicPrincipal);
    },

    /** @param {string} handle @param {string} password */
    authenticatePassword(handle, password) {
      const h = validateHandle(handle);
      if (!h || typeof password !== 'string') {
        verifyPassword(typeof password === 'string' ? password : '', getDummyPasswordHash());
        return null;
      }
      const row = store.get(`SELECT * FROM principals WHERE handle = ?`, [h]);
      if (!row) {
        verifyPassword(password, getDummyPasswordHash());
        return null;
      }
      if (!verifyPassword(password, row.password_hash)) return null;
      return publicPrincipal(row);
    },

    /**
     * Add an active contact relationship (and optionally reciprocate + set default).
     * @param {string} ownerId
     * @param {string} contactId
     * @param {string} label
     * @param {{ setDefault?: boolean }} [opts]
     */
    addContact(ownerId, contactId, label, opts = {}) {
      if (ownerId === contactId) {
        throw new DomainError('invalid_contact', 'Cannot add self as contact.');
      }
      const cleanLabel = validateMessageText(label);
      if (!cleanLabel || cleanLabel.length > 80) {
        throw new DomainError('invalid_label', 'Contact label must be 1-80 characters.');
      }
      const ts = now();
      return store.transaction(() => {
        if (!getPrincipalRow(ownerId) || !getPrincipalRow(contactId)) {
          throw new DomainError('not_found', 'Principal not found.', 404);
        }
        store.run(
          `INSERT INTO contacts (owner_id, contact_id, label, status, created_at)
           VALUES (?, ?, ?, 'active', ?)
           ON CONFLICT(owner_id, contact_id) DO UPDATE SET label = excluded.label, status = 'active'`,
          [ownerId, contactId, cleanLabel, ts],
        );
        const owner = getPrincipalRow(ownerId);
        if (opts.setDefault || !owner.default_recipient_id) {
          store.run(`UPDATE principals SET default_recipient_id = ?, updated_at = ? WHERE id = ?`, [
            contactId,
            ts,
            ownerId,
          ]);
        }
        return this.listContacts(ownerId);
      });
    },

    /** @param {string} ownerId */
    listContacts(ownerId) {
      return store
        .all(
          `SELECT c.contact_id, c.label, c.status, c.created_at, p.handle, p.display_name, p.urgent_opt_in
           FROM contacts c
           JOIN principals p ON p.id = c.contact_id
           WHERE c.owner_id = ? AND c.status = 'active'
           ORDER BY c.label ASC`,
          [ownerId],
        )
        .map((r) => ({
          id: r.contact_id,
          handle: r.handle,
          displayName: r.display_name,
          label: r.label,
          urgentOptIn: r.urgent_opt_in === 1,
          createdAt: Number(r.created_at),
        }));
    },

    /**
     * @param {string} principalId
     * @param {{ focusMode?: boolean, urgentOptIn?: boolean, urgentMaxPerHour?: number, requireTouchConfirm?: boolean, defaultRecipientId?: string | null }} patch
     */
    setSettings(principalId, patch) {
      const ts = now();
      return store.transaction(() => {
        const p = getPrincipalRow(principalId);
        if (!p) throw new DomainError('not_found', 'Principal not found.', 404);
        const focusMode = patch.focusMode !== undefined ? (patch.focusMode ? 1 : 0) : p.focus_mode;
        const urgentOptIn = patch.urgentOptIn !== undefined ? (patch.urgentOptIn ? 1 : 0) : p.urgent_opt_in;
        const requireTouchConfirm =
          patch.requireTouchConfirm !== undefined
            ? patch.requireTouchConfirm
              ? 1
              : 0
            : p.require_touch_confirm;
        const urgentMaxPerHour =
          patch.urgentMaxPerHour !== undefined
            ? Math.min(20, Math.max(1, Math.floor(Number(patch.urgentMaxPerHour))))
            : p.urgent_max_per_hour;
        if (!Number.isInteger(urgentMaxPerHour)) {
          throw new DomainError('invalid_rate', 'Urgent max per hour must be 1-20.');
        }
        let defaultRecipientId = p.default_recipient_id;
        if (patch.defaultRecipientId !== undefined) {
          if (patch.defaultRecipientId === null || patch.defaultRecipientId === '') {
            defaultRecipientId = null;
          } else {
            if (!getActiveContact(principalId, patch.defaultRecipientId)) {
              throw new DomainError('invalid_recipient', 'Default recipient must be an active contact.', 403);
            }
            defaultRecipientId = patch.defaultRecipientId;
          }
        }
        store.run(
          `UPDATE principals
           SET focus_mode = ?, urgent_opt_in = ?, urgent_max_per_hour = ?, require_touch_confirm = ?, default_recipient_id = ?, updated_at = ?
           WHERE id = ?`,
          [focusMode, urgentOptIn, urgentMaxPerHour, requireTouchConfirm, defaultRecipientId, ts, principalId],
        );
        const indicator = reconcileIndicator(principalId, ts);
        return {
          principal: publicPrincipal(getPrincipalRow(principalId)),
          indicator,
        };
      });
    },

    /**
     * Create a single-use or bounded invite code (plaintext returned once, hash stored).
     * @param {string} createdBy
     * @param {{ note?: string, maxUses?: number, ttlMs?: number }} [opts]
     */
    createInvite(createdBy, opts = {}) {
      const code = generateToken(18);
      const ts = now();
      const maxUses = Math.min(50, Math.max(1, Math.floor(Number(opts.maxUses ?? 1))));
      const ttlMs = Math.max(60_000, Number(opts.ttlMs ?? 7 * 24 * 60 * 60 * 1000));
      const expiresAt = ts + ttlMs;
      store.run(
        `INSERT INTO invites (code_hash, created_by, note, max_uses, uses, expires_at, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
        [sha256Hex(code), createdBy, opts.note ? String(opts.note).slice(0, 120) : null, maxUses, expiresAt, ts],
      );
      return { code, expiresAt, maxUses };
    },

    /**
     * Redeem an invite code to register a new principal and mutually link contacts with the inviter.
     * @param {{ code: string, handle: string, displayName: string, password: string }} input
     */
    redeemInvite(input) {
      if (typeof input.code !== 'string' || input.code.length < 8) {
        throw new DomainError('invalid_invite', 'Invalid invite code.', 403);
      }
      const ts = now();
      return store.transaction(() => {
        const hash = sha256Hex(input.code);
        const invite = store.get(`SELECT * FROM invites WHERE code_hash = ?`, [hash]);
        if (!invite || invite.expires_at < ts || invite.uses >= invite.max_uses) {
          throw new DomainError('invalid_invite', 'Invite code is invalid or expired.', 403);
        }
        const creator = getPrincipalRow(invite.created_by);
        if (!creator) throw new DomainError('invalid_invite', 'Invite issuer no longer exists.', 403);
        const principal = this.createPrincipal({
          handle: input.handle,
          displayName: input.displayName,
          password: input.password,
        });
        store.run(`UPDATE invites SET uses = uses + 1 WHERE code_hash = ?`, [hash]);
        this.addContact(principal.id, creator.id, creator.display_name, { setDefault: true });
        this.addContact(creator.id, principal.id, principal.displayName, { setDefault: false });
        return principal;
      });
    },

    // --- OAuth 2.0 Account Linking (Amazon Household safe: per-account, never per-device) ---

    /**
     * @param {{ principalId: string, clientId: string, redirectUri: string, scope?: string, codeChallenge?: string | null, codeChallengeMethod?: string | null }} input
     */
    createOAuthCode(input) {
      const code = generateToken(24);
      const ts = now();
      const method = input.codeChallenge ? (input.codeChallengeMethod || 'S256') : null;
      if (method && method !== 'S256') {
        throw new DomainError('unsupported_pkce', 'Only S256 PKCE code challenge is supported.');
      }
      store.run(
        `INSERT INTO oauth_codes (code_hash, principal_id, client_id, redirect_uri, scope, code_challenge, code_challenge_method, expires_at, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        [
          sha256Hex(code),
          input.principalId,
          input.clientId,
          input.redirectUri,
          input.scope ?? 'queuekindly',
          input.codeChallenge ?? null,
          method,
          ts + OAUTH_CODE_TTL_MS,
        ],
      );
      return code;
    },

    /**
     * @param {{ code: string, clientId: string, redirectUri: string, codeVerifier?: string | null }} input
     */
    exchangeOAuthCode(input) {
      const ts = now();
      return store.transaction(() => {
        const hash = sha256Hex(String(input.code ?? ''));
        const row = store.get(`SELECT * FROM oauth_codes WHERE code_hash = ?`, [hash]);
        if (!row || row.consumed_at !== null || row.expires_at < ts) {
          throw new DomainError('invalid_grant', 'Authorization code is invalid or expired.', 400);
        }
        if (row.client_id !== input.clientId || row.redirect_uri !== input.redirectUri) {
          throw new DomainError('invalid_grant', 'Client or redirect URI mismatch.', 400);
        }
        if (row.code_challenge) {
          if (typeof input.codeVerifier !== 'string' || !timingSafeEqualStr(pkceS256(input.codeVerifier), row.code_challenge)) {
            throw new DomainError('invalid_grant', 'Invalid PKCE code verifier.', 400);
          }
        }
        store.run(`UPDATE oauth_codes SET consumed_at = ? WHERE code_hash = ?`, [ts, hash]);
        const accessToken = generateToken(32);
        const refreshToken = generateToken(32);
        store.run(
          `INSERT INTO oauth_tokens (token_hash, kind, principal_id, client_id, scope, expires_at, revoked_at, created_at)
           VALUES (?, 'access', ?, ?, ?, ?, NULL, ?)`,
          [sha256Hex(accessToken), row.principal_id, row.client_id, row.scope, ts + OAUTH_ACCESS_TTL_MS, ts],
        );
        store.run(
          `INSERT INTO oauth_tokens (token_hash, kind, principal_id, client_id, scope, expires_at, revoked_at, created_at)
           VALUES (?, 'refresh', ?, ?, ?, ?, NULL, ?)`,
          [sha256Hex(refreshToken), row.principal_id, row.client_id, row.scope, ts + OAUTH_REFRESH_TTL_MS, ts],
        );
        return {
          token_type: 'Bearer',
          access_token: accessToken,
          expires_in: Math.floor(OAUTH_ACCESS_TTL_MS / 1000),
          refresh_token: refreshToken,
          scope: row.scope,
        };
      });
    },

    /**
     * @param {{ refreshToken: string, clientId: string }} input
     */
    refreshOAuthToken(input) {
      const ts = now();
      return store.transaction(() => {
        const hash = sha256Hex(String(input.refreshToken ?? ''));
        const row = store.get(`SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'`, [hash]);
        if (!row || row.revoked_at !== null || row.expires_at < ts || row.client_id !== input.clientId) {
          throw new DomainError('invalid_grant', 'Refresh token is invalid or expired.', 400);
        }
        store.run(`UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ?`, [ts, hash]);
        const accessToken = generateToken(32);
        const nextRefresh = generateToken(32);
        store.run(
          `INSERT INTO oauth_tokens (token_hash, kind, principal_id, client_id, scope, expires_at, revoked_at, created_at)
           VALUES (?, 'access', ?, ?, ?, ?, NULL, ?)`,
          [sha256Hex(accessToken), row.principal_id, row.client_id, row.scope, ts + OAUTH_ACCESS_TTL_MS, ts],
        );
        store.run(
          `INSERT INTO oauth_tokens (token_hash, kind, principal_id, client_id, scope, expires_at, revoked_at, created_at)
           VALUES (?, 'refresh', ?, ?, ?, ?, NULL, ?)`,
          [sha256Hex(nextRefresh), row.principal_id, row.client_id, row.scope, ts + OAUTH_REFRESH_TTL_MS, ts],
        );
        return {
          token_type: 'Bearer',
          access_token: accessToken,
          expires_in: Math.floor(OAUTH_ACCESS_TTL_MS / 1000),
          refresh_token: nextRefresh,
          scope: row.scope,
        };
      });
    },

    /** @param {string | null | undefined} accessToken */
    authenticateOAuthToken(accessToken) {
      if (typeof accessToken !== 'string' || accessToken.length < 16) return null;
      const ts = now();
      const row = store.get(
        `SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'access' AND revoked_at IS NULL AND expires_at >= ?`,
        [sha256Hex(accessToken), ts],
      );
      if (!row) return null;
      return publicPrincipal(getPrincipalRow(row.principal_id));
    },

    /**
     * Record/update which Alexa account userId is linked to a principal.
     * Never used as a substitute for OAuth token verification.
     * @param {string} alexaUserId
     * @param {string} principalId
     */
    bindAlexaUser(alexaUserId, principalId) {
      if (!alexaUserId || typeof alexaUserId !== 'string') return;
      const ts = now();
      store.run(
        `INSERT INTO alexa_links (alexa_user_id, principal_id, linked_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(alexa_user_id) DO UPDATE SET principal_id = excluded.principal_id, updated_at = excluded.updated_at`,
        [alexaUserId, principalId, ts, ts],
      );
    },

    // --- Web Sessions ---

    /** @param {string} principalId */
    createWebSession(principalId) {
      const token = generateToken(32);
      const csrfToken = generateToken(24);
      const ts = now();
      const expiresAt = ts + WEB_SESSION_TTL_MS;
      store.run(
        `INSERT INTO web_sessions (token_hash, principal_id, csrf_token, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [sha256Hex(token), principalId, csrfToken, expiresAt, ts],
      );
      return { token, csrfToken, expiresAt };
    },

    /** @param {string | null | undefined} token */
    authenticateWebSession(token) {
      if (typeof token !== 'string' || token.length < 16) return null;
      const ts = now();
      const row = store.get(
        `SELECT * FROM web_sessions WHERE token_hash = ? AND expires_at >= ?`,
        [sha256Hex(token), ts],
      );
      if (!row) return null;
      const principal = publicPrincipal(getPrincipalRow(row.principal_id));
      if (!principal) return null;
      return { principal, csrfToken: row.csrf_token, expiresAt: Number(row.expires_at) };
    },

    /** @param {string} token */
    revokeWebSession(token) {
      if (!token) return;
      store.run(`DELETE FROM web_sessions WHERE token_hash = ?`, [sha256Hex(token)]);
    },

    // --- Drafts & Explicit Delivery ---

    /** @param {string} principalId */
    getDraft(principalId) {
      const row = store.get(`SELECT * FROM drafts WHERE principal_id = ?`, [principalId]);
      if (!row) return null;
      const recipientIds = getDraftRecipientIds(principalId, row.recipient_id);
      const recipientLabels = recipientIds.map((rid) => labelForContact(principalId, rid));
      const recipientLabel =
        recipientIds.length > 1
          ? `All household (${recipientIds.length}): ${recipientLabels.join(', ')}`
          : recipientLabels[0] ?? 'Contact';
      return {
        principalId: row.principal_id,
        id: row.id,
        revision: Number(row.revision),
        recipientId: row.recipient_id,
        recipientIds,
        recipientLabels,
        recipientLabel,
        text: row.text,
        kind: row.kind ?? 'text',
        audioKey: row.audio_key ?? null,
        audioMime: row.audio_mime ?? null,
        audioDurationMs:
          row.audio_duration_ms === null || row.audio_duration_ms === undefined
            ? null
            : Number(row.audio_duration_ms),
        transcript: row.transcript ?? null,
        urgent: row.urgent === 1,
        mode: row.mode,
        sessionId: row.session_id ?? null,
        nonce: row.nonce,
        confirmedUntil: Number(row.confirmed_until),
        updatedAt: Number(row.updated_at),
      };
    },

    /**
     * Save or revise a draft and open a fresh 30-second confirmation window.
     * Supports single recipient, explicit recipientIds array, or recipientId === 'all' (queued household announce).
     * @param {string} principalId
     * @param {{
     *   text?: string,
     *   kind?: 'text' | 'voice_memo',
     *   audioKey?: string | null,
     *   audioMime?: string | null,
     *   audioDurationMs?: number | null,
     *   transcript?: string | null,
     *   recipientId?: string | null,
     *   recipientIds?: string[],
     *   urgent?: boolean,
     *   mode: 'voice' | 'touch' | 'web',
     *   sessionId?: string | null,
     * }} input
     */
    saveDraft(principalId, input) {
      const kind = input.kind ?? 'text';
      if (kind !== 'text' && kind !== 'voice_memo') {
        throw new DomainError('invalid_kind', 'Draft kind must be text or voice_memo.');
      }
      /** @type {string} */
      let body = '';
      /** @type {string | null} */
      let audioKey = null;
      /** @type {string | null} */
      let audioMime = null;
      /** @type {number | null} */
      let audioDurationMs = null;
      /** @type {string | null} */
      let transcript = null;

      if (kind === 'text') {
        const clean = validateMessageText(input.text);
        if (!clean) {
          throw new DomainError('invalid_text', 'Note must be 1-500 characters without control characters.');
        }
        body = clean;
      } else {
        if (!validateAudioKey(input.audioKey) || !String(input.audioKey).startsWith(`audio/${principalId}/`)) {
          throw new DomainError('invalid_audio_key', 'Audio key is invalid or not owned by sender.', 403);
        }
        if (typeof input.audioMime !== 'string' || !SUPPORTED_AUDIO_MIMES.includes(input.audioMime)) {
          throw new DomainError('unsupported_audio_mime', 'Unsupported audio MIME type.', 415);
        }
        audioKey = String(input.audioKey);
        audioMime = input.audioMime;
        body = validateOptionalCaption(input.text);
        audioDurationMs = validateOptionalDurationMs(input.audioDurationMs);
        transcript = validateOptionalTranscript(input.transcript);
      }

      const ts = now();
      return store.transaction(() => {
        const sender = getPrincipalRow(principalId);
        if (!sender) throw new DomainError('not_found', 'Sender not found.', 404);
        /** @type {string[]} */
        let targetRecipientIds = [];
        if (Array.isArray(input.recipientIds) && input.recipientIds.length > 0) {
          targetRecipientIds = [...new Set(input.recipientIds.filter((r) => typeof r === 'string' && r.length > 0))].sort();
        } else if (input.recipientId === 'all') {
          targetRecipientIds = store
            .all(
              `SELECT contact_id FROM contacts WHERE owner_id = ? AND status = 'active' ORDER BY contact_id ASC`,
              [principalId],
            )
            .map((r) => r.contact_id);
        } else {
          const single = input.recipientId ?? sender.default_recipient_id;
          if (single) targetRecipientIds = [single];
        }
        if (targetRecipientIds.length === 0) {
          throw new DomainError('invalid_recipient', 'Choose at least one active contact as recipient.', 403);
        }
        for (const rid of targetRecipientIds) {
          if (!getActiveContact(principalId, rid)) {
            throw new DomainError('invalid_recipient', 'Choose only active contacts as recipients.', 403);
          }
        }
        const urgent = Boolean(input.urgent);
        if (urgent) {
          for (const rid of targetRecipientIds) {
            const recipient = getPrincipalRow(rid);
            if (!recipient || recipient.urgent_opt_in !== 1) {
              throw new DomainError(
                'urgent_not_opted_in',
                targetRecipientIds.length > 1
                  ? 'One or more recipients have not opted in to urgent alerts.'
                  : 'Recipient has not opted in to urgent alerts.',
                403,
              );
            }
          }
        }
        const primaryRecipientId = targetRecipientIds[0];
        const existing = store.get(`SELECT * FROM drafts WHERE principal_id = ?`, [principalId]);
        const draftId = existing ? existing.id : randomUUID();
        const revision = existing ? Number(existing.revision) + 1 : 1;
        const nonce = generateToken(16);
        const confirmedUntil = ts + CONFIRMATION_TTL_MS;
        store.run(
          `INSERT INTO drafts (principal_id, id, revision, recipient_id, text, kind, audio_key, audio_mime, audio_duration_ms, transcript, urgent, mode, session_id, nonce, confirmed_until, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(principal_id) DO UPDATE SET
             id = excluded.id,
             revision = excluded.revision,
             recipient_id = excluded.recipient_id,
             text = excluded.text,
             kind = excluded.kind,
             audio_key = excluded.audio_key,
             audio_mime = excluded.audio_mime,
             audio_duration_ms = excluded.audio_duration_ms,
             transcript = excluded.transcript,
             urgent = excluded.urgent,
             mode = excluded.mode,
             session_id = excluded.session_id,
             nonce = excluded.nonce,
             confirmed_until = excluded.confirmed_until,
             updated_at = excluded.updated_at`,
          [
            principalId,
            draftId,
            revision,
            primaryRecipientId,
            body,
            kind,
            audioKey,
            audioMime,
            audioDurationMs,
            transcript,
            urgent ? 1 : 0,
            input.mode,
            input.sessionId ?? null,
            nonce,
            confirmedUntil,
            ts,
          ],
        );
        store.run(`DELETE FROM draft_recipients WHERE principal_id = ?`, [principalId]);
        for (const rid of targetRecipientIds) {
          store.run(
            `INSERT INTO draft_recipients (principal_id, recipient_id) VALUES (?, ?)`,
            [principalId, rid],
          );
        }
        if (existing?.audio_key && existing.audio_key !== audioKey) {
          enqueueAudioCleanupRow(existing.audio_key, 'draft_replaced', ts);
        }
        return this.getDraft(principalId);
      });
    },

    /**
     * Re-review an existing paused draft, refreshing its confirmation window for this session/mode.
     * @param {string} principalId
     * @param {{ mode: 'voice' | 'touch' | 'web', sessionId?: string | null }} input
     */
    reviewExistingDraft(principalId, input) {
      const existing = store.get(`SELECT * FROM drafts WHERE principal_id = ?`, [principalId]);
      if (!existing) return null;
      const recipientIds = getDraftRecipientIds(principalId, existing.recipient_id);
      return this.saveDraft(principalId, {
        text: existing.text,
        kind: existing.kind ?? 'text',
        audioKey: existing.audio_key ?? null,
        audioMime: existing.audio_mime ?? null,
        audioDurationMs:
          existing.audio_duration_ms === null || existing.audio_duration_ms === undefined
            ? null
            : Number(existing.audio_duration_ms),
        transcript: existing.transcript ?? null,
        recipientId: existing.recipient_id,
        recipientIds,
        urgent: existing.urgent === 1,
        mode: input.mode,
        sessionId: input.sessionId ?? null,
      });
    },

    /**
     * Disarm a draft's active confirmation window while keeping its content intact.
     * Optionally restricted to a matching sessionId (e.g. on SessionEndedRequest).
     * @param {string} principalId
     * @param {string | null} [onlyIfSessionId=null]
     */
    invalidateConfirmation(principalId, onlyIfSessionId = null) {
      const ts = now();
      if (onlyIfSessionId !== null) {
        return store.run(
          `UPDATE drafts SET confirmed_until = 0, updated_at = ? WHERE principal_id = ? AND session_id = ?`,
          [ts, principalId, onlyIfSessionId],
        ).changes;
      }
      return store.run(
        `UPDATE drafts SET confirmed_until = 0, updated_at = ? WHERE principal_id = ?`,
        [ts, principalId],
      ).changes;
    },

    /** @param {string} principalId */
    discardDraft(principalId) {
      const ts = now();
      return store.transaction(() => {
        const existing = store.get(`SELECT audio_key FROM drafts WHERE principal_id = ?`, [principalId]);
        store.run(`DELETE FROM draft_recipients WHERE principal_id = ?`, [principalId]);
        const deleted = store.run(`DELETE FROM drafts WHERE principal_id = ?`, [principalId]).changes > 0;
        if (deleted && existing?.audio_key) {
          enqueueAudioCleanupRow(existing.audio_key, 'draft_discarded', ts);
        }
        return deleted;
      });
    },

    /**
     * Atomically deliver the reviewed draft if confirmation, mode, session/nonce, and urgency rules pass.
     * @param {string} principalId
     * @param {{ mode: 'voice' | 'touch' | 'web', sessionId?: string | null, draftId?: string, revision?: number, nonce?: string }} proof
     */
    deliverDraft(principalId, proof) {
      const ts = now();
      return store.transaction(() => {
        const sender = getPrincipalRow(principalId);
        const draft = store.get(`SELECT * FROM drafts WHERE principal_id = ?`, [principalId]);
        if (!sender || !draft) {
          return { status: 'no_draft' };
        }
        if (ts > Number(draft.confirmed_until)) {
          return { status: 'review_required', reason: 'expired' };
        }
        if (proof.mode === 'voice') {
          if (sender.require_touch_confirm === 1) {
            return { status: 'touch_required', reason: 'require_touch_confirm' };
          }
          if (
            draft.mode !== 'voice' ||
            !proof.sessionId ||
            draft.session_id !== proof.sessionId
          ) {
            return { status: 'review_required', reason: 'voice_proof_mismatch' };
          }
        } else {
          // Touch on Echo Show may confirm a touch or voice draft (e.g. when require_touch_confirm is enabled).
          // Web proof may only confirm a web draft; voice can never confirm touch or web drafts.
          const modeAllowed =
            proof.mode === 'touch'
              ? draft.mode === 'touch' || draft.mode === 'voice'
              : draft.mode === proof.mode;
          const validToken =
            modeAllowed &&
            proof.draftId === draft.id &&
            Number(proof.revision) === Number(draft.revision) &&
            typeof proof.nonce === 'string' &&
            timingSafeEqualStr(proof.nonce, draft.nonce);
          const sessionOk = !draft.session_id || !proof.sessionId || draft.session_id === proof.sessionId;
          if (!validToken || !sessionOk) {
            return { status: 'review_required', reason: 'token_mismatch' };
          }
        }

        const recipientIds = getDraftRecipientIds(principalId, draft.recipient_id);
        if (recipientIds.length === 0) {
          return { status: 'invalid_recipient', reason: 'contact_not_active' };
        }
        for (const rid of recipientIds) {
          if (!getActiveContact(principalId, rid)) {
            return { status: 'invalid_recipient', reason: 'contact_not_active' };
          }
        }

        if (draft.urgent === 1) {
          for (const rid of recipientIds) {
            const recipient = getPrincipalRow(rid);
            if (!recipient || recipient.urgent_opt_in !== 1) {
              return { status: 'urgent_blocked', reason: 'not_opted_in' };
            }
            const recent = store.get(
              `SELECT COUNT(*) AS cnt FROM urgent_events WHERE sender_id = ? AND recipient_id = ? AND created_at >= ?`,
              [principalId, rid, ts - URGENT_WINDOW_MS],
            );
            if (Number(recent?.cnt ?? 0) >= Number(recipient.urgent_max_per_hour)) {
              return { status: 'urgent_rate_limited', reason: 'hourly_limit' };
            }
          }
        }

        /** @type {string[]} */
        const messageIds = [];
        /** @type {any[]} */
        const indicators = [];
        for (const rid of recipientIds) {
          if (draft.urgent === 1) {
            store.run(
              `INSERT INTO urgent_events (id, sender_id, recipient_id, created_at) VALUES (?, ?, ?, ?)`,
              [randomUUID(), principalId, rid, ts],
            );
          }
          const messageId = randomUUID();
          store.run(
            `INSERT INTO messages (id, from_id, to_id, text, kind, audio_key, audio_mime, audio_duration_ms, transcript, urgent, queued_at, offered_at, acknowledged_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
            [
              messageId,
              principalId,
              rid,
              draft.text,
              draft.kind ?? 'text',
              draft.audio_key ?? null,
              draft.audio_mime ?? null,
              draft.audio_duration_ms ?? null,
              draft.transcript ?? null,
              draft.urgent,
              ts,
            ],
          );
          messageIds.push(messageId);
          indicators.push(reconcileIndicator(rid, ts));
        }
        store.run(`DELETE FROM draft_recipients WHERE principal_id = ?`, [principalId]);
        store.run(`DELETE FROM drafts WHERE principal_id = ?`, [principalId]);
        return {
          status: 'sent',
          messageId: messageIds[0],
          messageIds,
          recipientId: recipientIds[0],
          recipientIds,
          kind: draft.kind ?? 'text',
          urgent: draft.urgent === 1,
          indicator: indicators[0],
          indicators,
        };
      });
    },

    // --- Inbox, Playback & Explicit Acknowledgement ---

    /** @param {string} principalId */
    getInbox(principalId) {
      return store
        .all(
          `SELECT * FROM messages WHERE to_id = ? AND acknowledged_at IS NULL ORDER BY queued_at ASC, id ASC`,
          [principalId],
        )
        .map((m) => ({
          id: m.id,
          fromId: m.from_id,
          fromLabel: labelForContact(principalId, m.from_id),
          toId: m.to_id,
          text: m.text,
          kind: m.kind ?? 'text',
          audioKey: m.audio_key ?? null,
          audioMime: m.audio_mime ?? null,
          audioDurationMs: m.audio_duration_ms === null || m.audio_duration_ms === undefined ? null : Number(m.audio_duration_ms),
          transcript: m.transcript ?? null,
          urgent: m.urgent === 1,
          queuedAt: Number(m.queued_at),
          offeredAt: m.offered_at === null ? null : Number(m.offered_at),
          acknowledgedAt: null,
        }));
    },

    /** @param {string} principalId @param {number} [limit=50] */
    getHistory(principalId, limit = 50) {
      const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
      return store
        .all(
          `SELECT * FROM messages
           WHERE (to_id = ? OR from_id = ?) AND acknowledged_at IS NOT NULL
           ORDER BY acknowledged_at DESC LIMIT ?`,
          [principalId, principalId, safeLimit],
        )
        .map((m) => ({
          id: m.id,
          fromId: m.from_id,
          fromLabel: labelForContact(principalId, m.from_id),
          toId: m.to_id,
          toLabel: labelForContact(principalId, m.to_id),
          direction: m.to_id === principalId ? 'received' : 'sent',
          text: m.text,
          kind: m.kind ?? 'text',
          audioKey: m.audio_key ?? null,
          audioMime: m.audio_mime ?? null,
          audioDurationMs: m.audio_duration_ms === null || m.audio_duration_ms === undefined ? null : Number(m.audio_duration_ms),
          transcript: m.transcript ?? null,
          urgent: m.urgent === 1,
          queuedAt: Number(m.queued_at),
          offeredAt: m.offered_at === null ? null : Number(m.offered_at),
          acknowledgedAt: Number(m.acknowledged_at),
        }));
    },

    /** @param {string} principalId @param {string} messageId */
    getMessageForPrincipal(principalId, messageId) {
      if (!messageId) return null;
      const m = store.get(
        `SELECT * FROM messages WHERE id = ? AND (to_id = ? OR from_id = ?)`,
        [messageId, principalId, principalId],
      );
      if (!m) return null;
      return {
        id: m.id,
        fromId: m.from_id,
        fromLabel: labelForContact(principalId, m.from_id),
        toId: m.to_id,
        toLabel: labelForContact(principalId, m.to_id),
        direction: m.to_id === principalId ? 'received' : 'sent',
        text: m.text,
        kind: m.kind ?? 'text',
        audioKey: m.audio_key ?? null,
        audioMime: m.audio_mime ?? null,
        audioDurationMs:
          m.audio_duration_ms === null || m.audio_duration_ms === undefined
            ? null
            : Number(m.audio_duration_ms),
        transcript: m.transcript ?? null,
        urgent: m.urgent === 1,
        queuedAt: Number(m.queued_at),
        offeredAt: m.offered_at === null ? null : Number(m.offered_at),
        acknowledgedAt: m.acknowledged_at === null ? null : Number(m.acknowledged_at),
      };
    },

    /**
     * Lookup recipient + audio metadata strictly for server-side HMAC capability verification.
     * @param {string} messageId
     */
    getRecipientMessageById(messageId) {
      if (!messageId) return null;
      const m = store.get(`SELECT * FROM messages WHERE id = ?`, [messageId]);
      if (!m) return null;
      return {
        id: m.id,
        fromId: m.from_id,
        toId: m.to_id,
        kind: m.kind ?? 'text',
        audioKey: m.audio_key ?? null,
        audioMime: m.audio_mime ?? null,
        audioDurationMs:
          m.audio_duration_ms === null || m.audio_duration_ms === undefined
            ? null
            : Number(m.audio_duration_ms),
        acknowledgedAt: m.acknowledged_at === null ? null : Number(m.acknowledged_at),
      };
    },

    /** @param {string} audioKey */
    isAudioKeyReferenced(audioKey) {
      if (!audioKey) return false;
      const row = store.get(
        `SELECT 1 AS ok FROM messages WHERE audio_key = ?
         UNION ALL
         SELECT 1 AS ok FROM drafts WHERE audio_key = ?
         LIMIT 1`,
        [audioKey, audioKey],
      );
      return Boolean(row);
    },

    /** @param {string} principalId */
    getCursor(principalId) {
      const row = store.get(`SELECT message_id FROM cursors WHERE principal_id = ?`, [principalId]);
      return row?.message_id ?? null;
    },

    /** @param {string} principalId */
    clearCursor(principalId) {
      return store.run(`DELETE FROM cursors WHERE principal_id = ?`, [principalId]).changes > 0;
    },

    /**
     * Set cursor and mark offered_at (if unset) for an unacknowledged recipient message.
     * NEVER sets acknowledged_at.
     * @param {string} principalId
     * @param {string} messageId
     */
    setCursorAndOffer(principalId, messageId) {
      const ts = now();
      return store.transaction(() => {
        const msg = store.get(
          `SELECT * FROM messages WHERE id = ? AND to_id = ? AND acknowledged_at IS NULL`,
          [messageId, principalId],
        );
        if (!msg) return null;
        store.run(
          `INSERT INTO cursors (principal_id, message_id, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(principal_id) DO UPDATE SET message_id = excluded.message_id, updated_at = excluded.updated_at`,
          [principalId, msg.id, ts],
        );
        if (msg.offered_at === null) {
          store.run(`UPDATE messages SET offered_at = ? WHERE id = ?`, [ts, msg.id]);
        }
        return this.getMessageForPrincipal(principalId, msg.id);
      });
    },

    /**
     * Read/replay/advance cursor WITHOUT ever acknowledging a message.
     * Advancing past the last waiting message clears cursor so Mark Heard cannot blindly ack.
     * @param {string} principalId
     * @param {{ action?: 'read' | 'again' | 'next', expectedMessageId?: string | null, silent?: boolean }} [opts]
     */
    showCurrent(principalId, opts = {}) {
      const action = opts.action ?? 'read';
      const expectedMessageId = opts.expectedMessageId ?? null;
      const silent = Boolean(opts.silent);
      const ts = now();
      return store.transaction(() => {
        const pending = this.getInbox(principalId);
        const cur = this.getCursor(principalId);
        if (expectedMessageId !== null && cur !== expectedMessageId) {
          return { status: 'stale', pendingCount: pending.length };
        }
        let idx = pending.findIndex((m) => m.id === cur);
        if (action === 'next') {
          idx = idx < 0 ? 0 : idx + 1;
        } else if (idx < 0) {
          idx = 0;
        }
        const m = pending[idx];
        if (!m) {
          // Clear cursor at end-of-queue so a subsequent "Mark heard" cannot silently ack the last item.
          store.run(`DELETE FROM cursors WHERE principal_id = ?`, [principalId]);
          return {
            status: pending.length > 0 ? 'end' : 'empty',
            pendingCount: pending.length,
          };
        }
        store.run(
          `INSERT INTO cursors (principal_id, message_id, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(principal_id) DO UPDATE SET message_id = excluded.message_id, updated_at = excluded.updated_at`,
          [principalId, m.id, ts],
        );
        if (!silent && m.offeredAt === null) {
          store.run(`UPDATE messages SET offered_at = ? WHERE id = ?`, [ts, m.id]);
          m.offeredAt = ts;
        }
        return {
          status: 'ok',
          message: m,
          pendingCount: pending.length,
        };
      });
    },

    /**
     * Explicitly acknowledge the current cursor message (with optional expectedMessageId check).
     * @param {string} principalId
     * @param {string | null} [expectedMessageId=null]
     */
    acknowledgeMessage(principalId, expectedMessageId = null) {
      const ts = now();
      return store.transaction(() => {
        const cur = this.getCursor(principalId);
        if (expectedMessageId !== null && cur !== expectedMessageId) {
          return { status: 'stale' };
        }
        if (!cur) return { status: 'no_current' };
        const msg = store.get(
          `SELECT * FROM messages WHERE id = ? AND to_id = ? AND acknowledged_at IS NULL`,
          [cur, principalId],
        );
        if (!msg) return { status: 'no_current' };
        store.run(`UPDATE messages SET acknowledged_at = ? WHERE id = ?`, [ts, msg.id]);
        store.run(`DELETE FROM cursors WHERE principal_id = ?`, [principalId]);
        const indicator = reconcileIndicator(principalId, ts);
        return { status: 'acknowledged', messageId: msg.id, indicator };
      });
    },

    /**
     * Explicitly acknowledge a specific message belonging to principalId (used by web inbox buttons).
     * @param {string} principalId
     * @param {string} messageId
     */
    acknowledgeMessageById(principalId, messageId) {
      const ts = now();
      return store.transaction(() => {
        const msg = store.get(
          `SELECT * FROM messages WHERE id = ? AND to_id = ?`,
          [messageId, principalId],
        );
        if (!msg) return { status: 'not_found' };
        if (msg.acknowledged_at !== null) {
          return { status: 'already_acknowledged', messageId: msg.id };
        }
        store.run(`UPDATE messages SET acknowledged_at = ? WHERE id = ?`, [ts, msg.id]);
        store.run(`DELETE FROM cursors WHERE principal_id = ? AND message_id = ?`, [principalId, msg.id]);
        const indicator = reconcileIndicator(principalId, ts);
        return { status: 'acknowledged', messageId: msg.id, indicator };
      });
    },

    // --- Indicator State & Targets ---

    /** @param {string} principalId */
    getIndicatorState(principalId) {
      const row = store.get(`SELECT * FROM indicator_state WHERE principal_id = ?`, [principalId]);
      return {
        desiredState: row?.desired_state ?? computeDesiredIndicator(principalId),
        deliveredState: row?.delivered_state ?? 'off',
        updatedAt: row ? Number(row.updated_at) : 0,
      };
    },

    /**
     * @param {string} principalId
     * @param {{ id?: string, adapter: 'mock' | 'voicemonkey' | 'webhook', targetName: string, config?: Record<string, any>, enabled?: boolean }} input
     */
    upsertIndicatorTarget(principalId, input) {
      const ts = now();
      const id = input.id ?? randomUUID();
      if (!['mock', 'voicemonkey', 'webhook'].includes(input.adapter)) {
        throw new DomainError('invalid_adapter', 'Unsupported indicator adapter.');
      }
      const targetName = validateMessageText(input.targetName);
      if (!targetName || targetName.length > 80) {
        throw new DomainError('invalid_target_name', 'Target name must be 1-80 characters without control characters.');
      }
      if (
        input.config !== undefined &&
        (input.config === null || typeof input.config !== 'object' || Array.isArray(input.config))
      ) {
        throw new DomainError('invalid_config', 'Indicator target config must be a plain object.');
      }
      const enabled = input.enabled !== false;
      return store.transaction(() => {
        if (!getPrincipalRow(principalId)) {
          throw new DomainError('not_found', 'Principal not found.', 404);
        }
        store.run(
          `INSERT INTO indicator_targets (id, principal_id, adapter, target_name, config_json, enabled, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             adapter = excluded.adapter,
             target_name = excluded.target_name,
             config_json = excluded.config_json,
             enabled = excluded.enabled,
             updated_at = excluded.updated_at`,
          [
            id,
            principalId,
            input.adapter,
            targetName,
            JSON.stringify(input.config ?? {}),
            enabled ? 1 : 0,
            ts,
          ],
        );
        if (enabled) {
          store.run(
            `INSERT INTO indicator_target_state (target_id, delivered_state, updated_at)
             VALUES (?, 'unknown', ?)
             ON CONFLICT(target_id) DO UPDATE SET
               delivered_state = 'unknown',
               updated_at = excluded.updated_at`,
            [id, ts],
          );
          const desired = computeDesiredIndicator(principalId);
          if (desired !== 'off') {
            const current = store.get(`SELECT * FROM indicator_state WHERE principal_id = ?`, [principalId]);
            if (!current) {
              store.run(
                `INSERT INTO indicator_state (principal_id, desired_state, delivered_state, updated_at) VALUES (?, ?, 'off', ?)`,
                [principalId, desired, ts],
              );
            } else {
              store.run(
                `UPDATE indicator_state SET desired_state = ?, delivered_state = 'unknown', updated_at = ? WHERE principal_id = ?`,
                [desired, ts, principalId],
              );
            }
            store.run(
              `UPDATE indicator_outbox SET status = 'superseded', completed_at = ? WHERE principal_id = ? AND status = 'pending' AND lease_until <= ?`,
              [ts, principalId, ts],
            );
            store.run(
              `INSERT INTO indicator_outbox (id, principal_id, desired_state, status, attempts, max_attempts, next_attempt_at, lease_until, created_at)
               VALUES (?, ?, ?, 'pending', 0, 8, ?, 0, ?)`,
              [randomUUID(), principalId, desired, ts, ts],
            );
          }
        }
        return id;
      });
    },

    /** @param {string} principalId */
    listIndicatorTargets(principalId) {
      return store
        .all(
          `SELECT id, principal_id, adapter, target_name, config_json, enabled, updated_at
           FROM indicator_targets WHERE principal_id = ? ORDER BY target_name ASC`,
          [principalId],
        )
        .map((r) => ({
          id: r.id,
          principalId: r.principal_id,
          adapter: r.adapter,
          targetName: r.target_name,
          config: JSON.parse(r.config_json),
          enabled: r.enabled === 1,
          updatedAt: Number(r.updated_at),
        }));
    },

    // --- Idempotency Receipts & Retention ---

    /** @param {string} principalId @param {string} requestId */
    getReceipt(principalId, requestId) {
      if (!requestId) return null;
      const key = `${principalId}:${requestId}`;
      const ts = now();
      const row = store.get(
        `SELECT response_json FROM receipts WHERE receipt_key = ? AND expires_at >= ?`,
        [key, ts],
      );
      return row ? JSON.parse(row.response_json) : null;
    },

    /** @param {string} principalId @param {string} requestId @param {any} responseObj */
    saveReceipt(principalId, requestId, responseObj) {
      if (!requestId) return;
      const key = `${principalId}:${requestId}`;
      const ts = now();
      store.run(
        `INSERT INTO receipts (receipt_key, principal_id, response_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(receipt_key) DO NOTHING`,
        [key, principalId, JSON.stringify(responseObj), ts, ts + RECEIPT_TTL_MS],
      );
    },

    /**
     * Bounded retention pruning. Unacknowledged messages are NEVER pruned.
     * @param {{ ackRetentionMs?: number }} [opts]
     */
    pruneExpired(opts = {}) {
      const ts = now();
      const ackCutoff = ts - Number(opts.ackRetentionMs ?? ACK_RETENTION_MS);
      return store.transaction(() => {
        const receipts = store.run(`DELETE FROM receipts WHERE expires_at < ?`, [ts]).changes;
        const oauthCodes = store.run(`DELETE FROM oauth_codes WHERE expires_at < ?`, [ts]).changes;
        const oauthTokens = store.run(`DELETE FROM oauth_tokens WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)`, [ts, ts - 86_400_000]).changes;
        const sessions = store.run(`DELETE FROM web_sessions WHERE expires_at < ?`, [ts]).changes;
        const urgentEvents = store.run(`DELETE FROM urgent_events WHERE created_at < ?`, [ts - URGENT_WINDOW_MS]).changes;
        const prunedAudioRows = store.all(
          `SELECT DISTINCT audio_key FROM messages WHERE acknowledged_at IS NOT NULL AND acknowledged_at < ? AND audio_key IS NOT NULL`,
          [ackCutoff],
        );
        const candidateAudioKeys = prunedAudioRows
          .map((r) => r.audio_key)
          .filter((k) => typeof k === 'string' && k.length > 0);
        const ackMessages = store.run(
          `DELETE FROM messages WHERE acknowledged_at IS NOT NULL AND acknowledged_at < ?`,
          [ackCutoff],
        ).changes;
        // Shared household-announce blobs must remain intact while ANY copy is still referenced.
        const prunedAudioKeys = candidateAudioKeys.filter((k) => !this.isAudioKeyReferenced(k));
        for (const k of prunedAudioKeys) {
          enqueueAudioCleanupRow(k, 'prune', ts);
        }
        store.run(
          `DELETE FROM indicator_outbox_deliveries
           WHERE outbox_id IN (
             SELECT id FROM indicator_outbox
             WHERE status IN ('delivered', 'superseded', 'failed') AND completed_at IS NOT NULL AND completed_at < ?
           )`,
          [ts - 7 * 86_400_000],
        );
        const outbox = store.run(
          `DELETE FROM indicator_outbox WHERE status IN ('delivered', 'superseded', 'failed') AND completed_at IS NOT NULL AND completed_at < ?`,
          [ts - 7 * 86_400_000],
        ).changes;
        return { receipts, oauthCodes, oauthTokens, sessions, urgentEvents, ackMessages, outbox, prunedAudioKeys };
      });
    },

    /**
     * Revoke all OAuth tokens/codes and remove stored Alexa account links for a principal.
     * @param {string} principalId
     */
    revokeAlexaAccess(principalId) {
      const ts = now();
      return store.transaction(() => {
        const revokedTokens = store.run(
          `UPDATE oauth_tokens SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL`,
          [ts, principalId],
        ).changes;
        store.run(
          `UPDATE oauth_codes SET consumed_at = ? WHERE principal_id = ? AND consumed_at IS NULL`,
          [ts, principalId],
        );
        const revokedLinks = store.run(
          `DELETE FROM alexa_links WHERE principal_id = ?`,
          [principalId],
        ).changes;
        return { revokedTokens, revokedLinks };
      });
    },

    /**
     * Permanently delete a principal and their personal records with full FK safety.
     * Preserves any shared household-announce audio blob still referenced by another user.
     * @param {string} principalId
     */
    deletePrincipal(principalId) {
      const ts = now();
      return store.transaction(() => {
        if (!getPrincipalRow(principalId)) {
          return { deleted: false, orphanedAudioKeys: [] };
        }
        const msgAudioRows = store.all(
          `SELECT DISTINCT audio_key FROM messages WHERE (from_id = ? OR to_id = ?) AND audio_key IS NOT NULL`,
          [principalId, principalId],
        );
        const draftAudioRows = store.all(
          `SELECT DISTINCT audio_key FROM drafts WHERE principal_id = ? AND audio_key IS NOT NULL`,
          [principalId],
        );
        const candidateAudioKeys = [
          ...new Set(
            [...msgAudioRows, ...draftAudioRows]
              .map((r) => r.audio_key)
              .filter((k) => typeof k === 'string' && k.length > 0),
          ),
        ];

        store.run(
          `UPDATE principals SET default_recipient_id = NULL, updated_at = ? WHERE default_recipient_id = ?`,
          [ts, principalId],
        );
        store.run(
          `DELETE FROM cursors WHERE principal_id = ? OR message_id IN (SELECT id FROM messages WHERE from_id = ? OR to_id = ?)`,
          [principalId, principalId, principalId],
        );
        store.run(`DELETE FROM draft_recipients WHERE principal_id = ? OR recipient_id = ?`, [principalId, principalId]);
        store.run(`DELETE FROM drafts WHERE principal_id = ? OR recipient_id = ?`, [principalId, principalId]);
        store.run(`DELETE FROM contacts WHERE owner_id = ? OR contact_id = ?`, [principalId, principalId]);
        store.run(`DELETE FROM invites WHERE created_by = ?`, [principalId]);
        store.run(`DELETE FROM alexa_links WHERE principal_id = ?`, [principalId]);
        store.run(`DELETE FROM oauth_codes WHERE principal_id = ?`, [principalId]);
        store.run(`DELETE FROM oauth_tokens WHERE principal_id = ?`, [principalId]);
        store.run(`DELETE FROM web_sessions WHERE principal_id = ?`, [principalId]);
        store.run(`DELETE FROM receipts WHERE principal_id = ?`, [principalId]);
        store.run(
          `DELETE FROM indicator_outbox_deliveries
           WHERE outbox_id IN (SELECT id FROM indicator_outbox WHERE principal_id = ?)
              OR target_id IN (SELECT id FROM indicator_targets WHERE principal_id = ?)`,
          [principalId, principalId],
        );
        store.run(
          `DELETE FROM indicator_target_state WHERE target_id IN (SELECT id FROM indicator_targets WHERE principal_id = ?)`,
          [principalId],
        );
        store.run(`DELETE FROM indicator_targets WHERE principal_id = ?`, [principalId]);
        store.run(`DELETE FROM indicator_state WHERE principal_id = ?`, [principalId]);
        store.run(`DELETE FROM indicator_outbox WHERE principal_id = ?`, [principalId]);
        store.run(`DELETE FROM urgent_events WHERE sender_id = ? OR recipient_id = ?`, [principalId, principalId]);
        store.run(`DELETE FROM messages WHERE from_id = ? OR to_id = ?`, [principalId, principalId]);
        store.run(`DELETE FROM principals WHERE id = ?`, [principalId]);

        const orphanedAudioKeys = candidateAudioKeys.filter((k) => !this.isAudioKeyReferenced(k));
        for (const k of orphanedAudioKeys) {
          enqueueAudioCleanupRow(k, 'delete_principal', ts);
        }
        return { deleted: true, orphanedAudioKeys };
      });
    },

    /**
     * Enqueue an unreferenced audio key for durable cleanup outside a larger transaction.
     * @param {string | null | undefined} audioKey
     * @param {string} [reason='orphan']
     */
    enqueueAudioCleanup(audioKey, reason = 'orphan') {
      return enqueueAudioCleanupRow(audioKey, reason, now());
    },

    /**
     * List pending durable audio cleanup rows oldest-first.
     * @param {number} [limit=100]
     */
    listPendingAudioCleanup(limit = 100) {
      const cap = Math.max(1, Math.min(1000, Number(limit) || 100));
      return store
        .all(
          `SELECT audio_key, reason, attempts, last_error, queued_at, updated_at
           FROM audio_cleanup_queue
           ORDER BY queued_at ASC, audio_key ASC
           LIMIT ?`,
          [cap],
        )
        .map((r) => ({
          audioKey: r.audio_key,
          reason: r.reason,
          attempts: Number(r.attempts),
          lastError: r.last_error ?? null,
          queuedAt: Number(r.queued_at),
          updatedAt: Number(r.updated_at),
        }));
    },

    /** @param {string} audioKey */
    markAudioCleanupDone(audioKey) {
      if (!audioKey) return 0;
      return store.run(`DELETE FROM audio_cleanup_queue WHERE audio_key = ?`, [audioKey]).changes;
    },

    /**
     * Record a failed blob deletion attempt without dropping the queued key.
     * @param {string} audioKey
     * @param {unknown} err
     * @param {string[]} [redactSecrets]
     */
    recordAudioCleanupFailure(audioKey, err, redactSecrets = []) {
      const ts = now();
      const message = safeErrorMessage(err, redactSecrets);
      return store.run(
        `UPDATE audio_cleanup_queue
         SET attempts = attempts + 1, last_error = ?, updated_at = ?
         WHERE audio_key = ?`,
        [message, ts, audioKey],
      ).changes;
    },

    /**
     * Drain queued audio blob deletions idempotently; catches failures per key so one error
     * never blocks remaining entries or loses pending work.
     * @param {import('./audio-store.mjs').AudioStore | null | undefined} audioStore
     * @param {{ limit?: number, redactSecrets?: string[] }} [opts]
     */
    async drainAudioCleanup(audioStore, opts = {}) {
      const pending = this.listPendingAudioCleanup(opts.limit ?? 100);
      if (!audioStore) {
        const remaining = Number(
          store.get(`SELECT COUNT(*) AS cnt FROM audio_cleanup_queue`)?.cnt ?? 0,
        );
        return {
          deleted: [],
          skippedReferenced: [],
          failed: [],
          remaining,
          pendingKeys: pending.map((r) => r.audioKey),
        };
      }
      /** @type {string[]} */
      const deleted = [];
      /** @type {string[]} */
      const skippedReferenced = [];
      /** @type {Array<{ audioKey: string, error: string }>} */
      const failed = [];
      for (const item of pending) {
        try {
          if (this.isAudioKeyReferenced(item.audioKey)) {
            this.markAudioCleanupDone(item.audioKey);
            skippedReferenced.push(item.audioKey);
            continue;
          }
          await audioStore.delete(item.audioKey);
          this.markAudioCleanupDone(item.audioKey);
          deleted.push(item.audioKey);
        } catch (err) {
          const message = safeErrorMessage(err, opts.redactSecrets ?? []);
          this.recordAudioCleanupFailure(item.audioKey, err, opts.redactSecrets ?? []);
          failed.push({ audioKey: item.audioKey, error: message });
        }
      }
      const remaining = Number(
        store.get(`SELECT COUNT(*) AS cnt FROM audio_cleanup_queue`)?.cnt ?? 0,
      );
      return { deleted, skippedReferenced, failed, remaining };
    },

    /**
     * Export a principal's own portable data (zero password hashes or session/OAuth secrets).
     * @param {string} principalId
     */
    exportUserData(principalId) {
      const principal = this.getPrincipal(principalId);
      if (!principal) throw new DomainError('not_found', 'Principal not found.', 404);
      const draft = this.getDraft(principalId);
      return {
        exportedAt: now(),
        principal,
        contacts: this.listContacts(principalId),
        indicator: this.getIndicatorState(principalId),
        pendingInbox: this.getInbox(principalId),
        history: this.getHistory(principalId, 200),
        draft: draft
          ? {
              id: draft.id,
              revision: draft.revision,
              recipientId: draft.recipientId,
              recipientIds: draft.recipientIds,
              recipientLabels: draft.recipientLabels,
              recipientLabel: draft.recipientLabel,
              text: draft.text,
              kind: draft.kind,
              audioKey: draft.audioKey,
              audioMime: draft.audioMime,
              audioDurationMs: draft.audioDurationMs,
              transcript: draft.transcript,
              urgent: draft.urgent,
              updatedAt: draft.updatedAt,
            }
          : null,
      };
    },
  };
}
