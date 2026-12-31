// @ts-check
// Portable voice-memo blob store contract + strict magic-byte audio format sniffing.
// Zero runtime dependencies; supports memory, local filesystem, and Cloudflare R2 backends.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const MAX_AUDIO_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MIN_AUDIO_DURATION_MS = 200;
export const MAX_AUDIO_DURATION_MS = 120_000;

export const SUPPORTED_AUDIO_MIMES = Object.freeze([
  'audio/mpeg',
  'audio/mp4',
  'audio/webm',
  'audio/ogg',
  'audio/wav',
]);

export const ECHO_AUDIOPLAYER_MIMES = Object.freeze([
  'audio/mpeg',
  'audio/mp4',
]);

const MP4_AUDIO_BRANDS = new Set([
  'M4A ',
  'M4B ',
  'mp42',
  'isom',
  'mp41',
  '3gp4',
  '3gp5',
  'dash',
  'aac ',
]);

const AUDIO_KEY_RE = /^audio\/[a-zA-Z0-9_-]{1,64}\/[a-zA-Z0-9_-]{1,64}\.(mp3|m4a|webm|ogg|wav)$/;
const KEY_SEGMENT_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const EXT_RE = /^(mp3|m4a|webm|ogg|wav)$/;

/**
 * @typedef {{
 *   kind: 'memory' | 'fs' | 'r2',
 *   put(key: string, bytes: Uint8Array, opts: { contentType: string }): Promise<{ key: string, contentType: string, sizeBytes: number }>,
 *   get(key: string): Promise<{ bytes: Uint8Array, contentType: string, sizeBytes: number } | null>,
 *   delete(key: string): Promise<void>,
 * }} AudioStore
 */

/** @param {string | null | undefined} mime */
export function isEchoPlayableAudioMime(mime) {
  return mime === 'audio/mpeg' || mime === 'audio/mp4';
}

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 */
function asciiSlice(bytes, start, end) {
  let out = '';
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

/**
 * Strictly detect audio format from magic bytes (never trusts client Content-Type).
 * Rejects payloads smaller than 12 bytes or larger than MAX_AUDIO_BYTES.
 * @param {Uint8Array} bytes
 * @returns {{ mime: string, ext: string, echoPlayable: boolean } | null}
 */
export function detectAudioFormat(bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.byteLength < 12 || bytes.byteLength > MAX_AUDIO_BYTES) return null;

  // MP3 with ID3v2 header
  if (
    bytes[0] === 0x49 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x33 &&
    bytes[3] < 0xff &&
    bytes[4] < 0xff
  ) {
    return { mime: 'audio/mpeg', ext: 'mp3', echoPlayable: true };
  }

  // Raw MPEG Audio frame sync
  if (
    bytes[0] === 0xff &&
    (bytes[1] & 0xe0) === 0xe0 &&
    (bytes[1] & 0x18) !== 0x08 &&
    (bytes[1] & 0x06) !== 0x00 &&
    (bytes[2] & 0xf0) !== 0xf0 &&
    (bytes[2] & 0x0c) !== 0x0c
  ) {
    return { mime: 'audio/mpeg', ext: 'mp3', echoPlayable: true };
  }

  // MP4 / M4A container
  if (asciiSlice(bytes, 4, 8) === 'ftyp' && MP4_AUDIO_BRANDS.has(asciiSlice(bytes, 8, 12))) {
    return { mime: 'audio/mp4', ext: 'm4a', echoPlayable: true };
  }

  // WebM (EBML header)
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { mime: 'audio/webm', ext: 'webm', echoPlayable: false };
  }

  // Ogg container
  if (asciiSlice(bytes, 0, 4) === 'OggS') {
    return { mime: 'audio/ogg', ext: 'ogg', echoPlayable: false };
  }

  // WAV (RIFF....WAVE)
  if (asciiSlice(bytes, 0, 4) === 'RIFF' && asciiSlice(bytes, 8, 12) === 'WAVE') {
    return { mime: 'audio/wav', ext: 'wav', echoPlayable: false };
  }

  return null;
}

/** @param {unknown} key */
export function validateAudioKey(key) {
  return typeof key === 'string' && AUDIO_KEY_RE.test(key);
}

/**
 * Build a validated, principal-scoped audio object key.
 * @param {string} principalId
 * @param {string} blobId
 * @param {string} ext
 */
export function buildAudioKey(principalId, blobId, ext) {
  if (!KEY_SEGMENT_RE.test(principalId)) {
    throw new Error('Invalid principalId for audio key');
  }
  if (!KEY_SEGMENT_RE.test(blobId)) {
    throw new Error('Invalid blobId for audio key');
  }
  if (!EXT_RE.test(ext)) {
    throw new Error('Invalid audio extension');
  }
  return `audio/${principalId}/${blobId}.${ext}`;
}

/** @param {string} key */
function assertValidKey(key) {
  if (!validateAudioKey(key)) {
    throw new Error('Invalid audio object key');
  }
}

/**
 * In-memory AudioStore for tests.
 * @returns {AudioStore}
 */
export function createMemoryAudioStore() {
  /** @type {Map<string, { bytes: Uint8Array, contentType: string, sizeBytes: number }>} */
  const items = new Map();
  return {
    kind: 'memory',
    async put(key, bytes, { contentType }) {
      assertValidKey(key);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      items.set(key, { bytes: copy, contentType, sizeBytes: copy.byteLength });
      return { key, contentType, sizeBytes: copy.byteLength };
    },
    async get(key) {
      assertValidKey(key);
      const found = items.get(key);
      if (!found) return null;
      const copy = new Uint8Array(found.bytes.byteLength);
      copy.set(found.bytes);
      return { bytes: copy, contentType: found.contentType, sizeBytes: found.sizeBytes };
    },
    async delete(key) {
      assertValidKey(key);
      items.delete(key);
    },
  };
}

/**
 * Local filesystem AudioStore with atomic temp-write + rename and strict path containment.
 * @param {string} rootDir
 * @returns {AudioStore}
 */
export function createFsAudioStore(rootDir) {
  fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  const rootResolved = path.resolve(rootDir);

  /** @param {string} key */
  function resolveKeyPath(key) {
    assertValidKey(key);
    const resolved = path.resolve(rootResolved, key);
    if (!resolved.startsWith(rootResolved + path.sep)) {
      throw new Error('Audio key escapes storage root');
    }
    return resolved;
  }

  return {
    kind: 'fs',
    async put(key, bytes, { contentType }) {
      const target = resolveKeyPath(key);
      const metaTarget = `${target}.meta.json`;
      const dir = path.dirname(target);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const nonce = randomBytes(8).toString('hex');
      const tmpData = `${target}.tmp-${nonce}`;
      const tmpMeta = `${metaTarget}.tmp-${nonce}`;
      const metaBody = JSON.stringify({ contentType, sizeBytes: bytes.byteLength });
      try {
        fs.writeFileSync(tmpData, bytes, { mode: 0o600 });
        fs.writeFileSync(tmpMeta, metaBody, { mode: 0o600 });
        fs.renameSync(tmpData, target);
        fs.renameSync(tmpMeta, metaTarget);
      } catch (err) {
        try { fs.rmSync(tmpData, { force: true }); } catch {}
        try { fs.rmSync(tmpMeta, { force: true }); } catch {}
        throw err;
      }
      return { key, contentType, sizeBytes: bytes.byteLength };
    },
    async get(key) {
      const target = resolveKeyPath(key);
      const metaTarget = `${target}.meta.json`;
      try {
        const bytes = new Uint8Array(fs.readFileSync(target));
        let contentType = 'application/octet-stream';
        try {
          const meta = JSON.parse(fs.readFileSync(metaTarget, 'utf8'));
          if (typeof meta?.contentType === 'string') contentType = meta.contentType;
        } catch {}
        return { bytes, contentType, sizeBytes: bytes.byteLength };
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
          return null;
        }
        throw err;
      }
    },
    async delete(key) {
      const target = resolveKeyPath(key);
      const metaTarget = `${target}.meta.json`;
      for (const file of [target, metaTarget]) {
        try {
          fs.unlinkSync(file);
        } catch (err) {
          if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) {
            throw err;
          }
        }
      }
    },
  };
}

/**
 * Cloudflare R2 AudioStore adapter.
 * @param {{ put(key: string, value: any, opts?: any): Promise<any>, get(key: string): Promise<any>, delete(key: string): Promise<any> }} r2Bucket
 * @returns {AudioStore}
 */
export function createR2AudioStore(r2Bucket) {
  return {
    kind: 'r2',
    async put(key, bytes, { contentType }) {
      assertValidKey(key);
      await r2Bucket.put(key, bytes, { httpMetadata: { contentType } });
      return { key, contentType, sizeBytes: bytes.byteLength };
    },
    async get(key) {
      assertValidKey(key);
      const obj = await r2Bucket.get(key);
      if (!obj) return null;
      const bytes = new Uint8Array(await obj.arrayBuffer());
      const contentType = obj.httpMetadata?.contentType || 'application/octet-stream';
      return { bytes, contentType, sizeBytes: bytes.byteLength };
    },
    async delete(key) {
      assertValidKey(key);
      await r2Bucket.delete(key);
    },
  };
}
