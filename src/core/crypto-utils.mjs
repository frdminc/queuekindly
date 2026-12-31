// @ts-check
// Standard-library crypto, password hashing, token hashing, and encrypted snapshot helpers.
// Compatible with Node.js >=22.13 and Cloudflare Workers nodejs_compat.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { SCHEMA_VERSION, TABLE_ORDER } from './schema.mjs';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const BACKUP_FORMAT = 'queuekindly-backup-v1';
const BACKUP_AAD = Buffer.from(BACKUP_FORMAT, 'utf8');
export const AUDIO_URL_TTL_SEC = 300;
export const MAX_AUDIO_URL_TTL_SEC = 3600;

/**
 * Generate a URL-safe opaque token.
 * @param {number} [bytes=32]
 */
export function generateToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

/**
 * Hash a token/secret for storage so plaintext tokens are never persisted.
 * @param {string} value
 */
export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

/**
 * Compute RFC 7636 S256 PKCE code challenge.
 * @param {string} verifier
 */
export function pkceS256(verifier) {
  return createHash('sha256').update(String(verifier), 'utf8').digest('base64url');
}

/**
 * Constant-time string comparison (hashes both inputs to fixed 32 bytes first).
 * @param {string} a
 * @param {string} b
 */
export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const da = createHash('sha256').update(a, 'utf8').digest();
  const db = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(da, db);
}

/**
 * Hash a user password using scrypt with a random 16-byte salt.
 * @param {string} password
 */
export function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 8) {
    throw new Error('Password must be at least 8 characters');
  }
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Verify a password against an encoded scrypt hash in constant time.
 * @param {string} password
 * @param {string} stored
 */
export function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) || n < 1024 || n > 131072) {
    return false;
  }
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (salt.length < 16 || expected.length !== 64) return false;
  const actual = scryptSync(password, salt, expected.length, { N: n, r, p });
  return timingSafeEqual(actual, expected);
}

/**
 * Export all portable database rows into a versioned JSON snapshot.
 * Works identically on node:sqlite and Cloudflare Durable Objects SQLite.
 * @param {import('./store-sqlite.mjs').SqlStore} store
 * @param {number} [nowMs=Date.now()]
 */
export function exportSnapshot(store, nowMs = Date.now()) {
  return store.transaction(() => {
    /** @type {Record<string, any[]>} */
    const tables = {};
    for (const table of TABLE_ORDER) {
      tables[table] = store.all(`SELECT * FROM ${table}`);
    }
    return {
      format: BACKUP_FORMAT,
      schemaVersion: SCHEMA_VERSION,
      exportedAt: nowMs,
      tables,
    };
  });
}

/**
 * Import a portable JSON snapshot into a store atomically.
 * Handles self-referential principals.default_recipient_id in two passes.
 * @param {import('./store-sqlite.mjs').SqlStore} store
 * @param {any} snapshot
 * @param {{ replace?: boolean }} [opts]
 */
export function importSnapshot(store, snapshot, opts = {}) {
  if (!snapshot || snapshot.format !== BACKUP_FORMAT || snapshot.schemaVersion !== SCHEMA_VERSION) {
    throw new Error('Invalid or unsupported backup snapshot');
  }
  if (!snapshot.tables || typeof snapshot.tables !== 'object') {
    throw new Error('Snapshot missing tables object');
  }
  const replace = opts.replace !== false;

  store.transaction(() => {
    if (replace) {
      for (const table of [...TABLE_ORDER].reverse()) {
        if (table === 'schema_meta') continue;
        store.run(`DELETE FROM ${table}`);
      }
      store.run(`DELETE FROM schema_meta`);
    }

    /** @type {Array<{ id: string, default_recipient_id: string }>} */
    const deferredDefaults = [];

    for (const table of TABLE_ORDER) {
      const rows = snapshot.tables[table];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const copy = { ...row };
        if (table === 'principals' && copy.default_recipient_id) {
          deferredDefaults.push({ id: copy.id, default_recipient_id: copy.default_recipient_id });
          copy.default_recipient_id = null;
        }
        const cols = Object.keys(copy);
        if (cols.some((c) => !/^[a-z_]+$/.test(c))) {
          throw new Error(`Invalid column name in snapshot table ${table}`);
        }
        const placeholders = cols.map(() => '?').join(', ');
        const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`;
        store.run(sql, cols.map((c) => copy[c]));
      }
    }

    for (const item of deferredDefaults) {
      store.run(`UPDATE principals SET default_recipient_id = ? WHERE id = ?`, [
        item.default_recipient_id,
        item.id,
      ]);
    }
  });
}

/**
 * Export SQLite tables AND all referenced voice-memo audio blobs into a portable bundle.
 * @param {import('./store-sqlite.mjs').SqlStore} store
 * @param {import('./audio-store.mjs').AudioStore | null} audioStore
 * @param {number} [nowMs=Date.now()]
 */
export async function exportBundle(store, audioStore, nowMs = Date.now()) {
  const snapshot = exportSnapshot(store, nowMs);
  /** @type {Set<string>} */
  const keys = new Set();
  for (const row of snapshot.tables.messages ?? []) {
    if (typeof row?.audio_key === 'string' && row.audio_key) keys.add(row.audio_key);
  }
  for (const row of snapshot.tables.drafts ?? []) {
    if (typeof row?.audio_key === 'string' && row.audio_key) keys.add(row.audio_key);
  }
  if (keys.size > 0 && !audioStore) {
    throw new Error('Audio store required to export snapshot containing voice-memo audio references');
  }
  /** @type {Record<string, { contentType: string, dataBase64: string }>} */
  const audioBlobs = {};
  if (audioStore) {
    for (const key of keys) {
      const found = await audioStore.get(key);
      if (!found) {
        throw new Error(`Export failed: missing audio blob ${key}`);
      }
      audioBlobs[key] = {
        contentType: found.contentType,
        dataBase64: Buffer.from(found.bytes).toString('base64'),
      };
    }
  }
  return { ...snapshot, audioBlobs };
}

/**
 * Import a portable snapshot bundle (SQLite rows + optional audioBlobs) and verify referenced audio keys.
 * @param {import('./store-sqlite.mjs').SqlStore} store
 * @param {import('./audio-store.mjs').AudioStore | null} audioStore
 * @param {any} snapshot
 * @param {{ replace?: boolean, verifyAudio?: boolean }} [opts]
 */
export async function importBundle(store, audioStore, snapshot, opts = {}) {
  /** @type {Set<string>} */
  const needed = new Set();
  for (const row of snapshot?.tables?.messages ?? []) {
    if (typeof row?.audio_key === 'string' && row.audio_key) needed.add(row.audio_key);
  }
  for (const row of snapshot?.tables?.drafts ?? []) {
    if (typeof row?.audio_key === 'string' && row.audio_key) needed.add(row.audio_key);
  }
  if (needed.size > 0 && !audioStore) {
    throw new Error('Audio store required to import snapshot containing voice-memo audio references');
  }
  importSnapshot(store, snapshot, opts);
  let restoredAudioCount = 0;
  /** @type {string[]} */
  const verifiedAudioKeys = [];
  if (audioStore && snapshot?.audioBlobs && typeof snapshot.audioBlobs === 'object') {
    for (const [key, entry] of Object.entries(snapshot.audioBlobs)) {
      if (!entry || typeof entry !== 'object' || typeof entry.dataBase64 !== 'string') continue;
      const bytes = new Uint8Array(Buffer.from(entry.dataBase64, 'base64'));
      const contentType = typeof entry.contentType === 'string' ? entry.contentType : 'application/octet-stream';
      await audioStore.put(key, bytes, { contentType });
      restoredAudioCount++;
    }
  }
  if (audioStore && opts.verifyAudio !== false) {
    for (const key of needed) {
      const check = await audioStore.get(key);
      if (!check) {
        throw new Error(`Restore verification failed: missing audio blob ${key}`);
      }
      verifiedAudioKeys.push(key);
    }
  }
  return { restoredAudioCount, verifiedAudioKeys };
}

/**
 * Encrypt a JSON-serializable snapshot using AES-256-GCM + scrypt key derivation.
 * @param {any} snapshot
 * @param {string} passphrase
 */
export function encryptSnapshot(snapshot, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 12) {
    throw new Error('Backup passphrase must be at least 12 characters');
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(BACKUP_AAD);
  const plaintext = Buffer.from(JSON.stringify(snapshot), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: BACKUP_FORMAT,
    kdf: 'scrypt',
    n: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

/**
 * Decrypt and verify an encrypted backup envelope.
 * @param {any} envelope
 * @param {string} passphrase
 */
export function decryptSnapshot(envelope, passphrase) {
  if (!envelope || envelope.format !== BACKUP_FORMAT || envelope.kdf !== 'scrypt') {
    throw new Error('Invalid encrypted backup envelope');
  }
  if (typeof passphrase !== 'string' || passphrase.length < 12) {
    throw new Error('Backup passphrase must be at least 12 characters');
  }
  const n = Number(envelope.n);
  const r = Number(envelope.r);
  const p = Number(envelope.p);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) || n < 1024 || n > 131072) {
    throw new Error('Invalid KDF parameters');
  }
  const salt = Buffer.from(String(envelope.salt), 'base64');
  const iv = Buffer.from(String(envelope.iv), 'base64');
  const tag = Buffer.from(String(envelope.tag), 'base64');
  const ciphertext = Buffer.from(String(envelope.ciphertext), 'base64');
  const key = scryptSync(passphrase, salt, 32, { N: n, r, p });
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(BACKUP_AAD);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8'));
}

/**
 * Sign a short-lived capability token for AudioPlayer HTTPS:443 voice-memo streaming.
 * @param {{ messageId: string, principalId: string, audioKey: string, expiresAtSec: number, secret: string }} input
 */
export function signAudioAccess(input) {
  if (typeof input.secret !== 'string' || input.secret.length < 16) {
    throw new Error('Audio signing secret must be at least 16 characters');
  }
  const payload = `queuekindly-audio-v1\n${input.messageId}\n${input.principalId}\n${input.audioKey}\n${input.expiresAtSec}`;
  return createHmac('sha256', input.secret).update(payload, 'utf8').digest('base64url');
}

/**
 * Verify a short-lived HMAC capability signature for voice-memo playback (fail closed).
 * @param {{ messageId: string, principalId: string, audioKey: string, expiresAtSec: number, sig: string | null | undefined, secret: string | null | undefined, nowMs?: number }} input
 */
export function verifyAudioAccess(input) {
  if (typeof input.secret !== 'string' || input.secret.length < 16) return false;
  if (!Number.isInteger(input.expiresAtSec)) return false;
  if (typeof input.sig !== 'string' || !input.sig) return false;
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (input.expiresAtSec < nowSec || input.expiresAtSec > nowSec + MAX_AUDIO_URL_TTL_SEC) {
    return false;
  }
  const expected = signAudioAccess({
    messageId: input.messageId,
    principalId: input.principalId,
    audioKey: input.audioKey,
    expiresAtSec: input.expiresAtSec,
    secret: input.secret,
  });
  return timingSafeEqualStr(input.sig, expected);
}

/**
 * Strip secret values and bound error strings before persisting or logging.
 * @param {unknown} err
 * @param {string[]} [secrets]
 */
export function safeErrorMessage(err, secrets = []) {
  let msg = err instanceof Error ? err.message : String(err);
  for (const s of secrets) {
    if (s && s.length >= 4) {
      msg = msg.replaceAll(s, '[REDACTED]');
    }
  }
  return msg.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 240);
}
