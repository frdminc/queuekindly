// @ts-check
// Pure-Node DER ASN.1 X.509 v3 certificate chain generator for ASK verification tests.
// Requires zero external openssl binary.
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';

/** @param {number} len */
function derLen(len) {
  if (len < 128) return Buffer.from([len]);
  /** @type {number[]} */
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** @param {number} tag @param {Buffer} content */
function derTlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

/** @param {Buffer[]} items */
const derSeq = (...items) => derTlv(0x30, Buffer.concat(items));
/** @param {Buffer[]} items */
const derSet = (...items) => derTlv(0x31, Buffer.concat(items));
/** @param {Buffer} bytes */
const derInt = (bytes) => {
  const b = bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes;
  return derTlv(0x02, b);
};
/** @param {boolean} val */
const derBool = (val) => derTlv(0x01, Buffer.from([val ? 0xff : 0x00]));
/** @param {Buffer} bytes @param {number} [unusedBits=0] */
const derBitStr = (bytes, unusedBits = 0) =>
  derTlv(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
/** @param {Buffer} bytes */
const derOctet = (bytes) => derTlv(0x04, bytes);
/** @param {number[]} oid */
function derOid(oid) {
  /** @type {number[]} */
  const out = [oid[0] * 40 + oid[1]];
  for (let i = 2; i < oid.length; i++) {
    let v = oid[i];
    if (v === 0) {
      out.push(0);
      continue;
    }
    /** @type {number[]} */
    const enc = [];
    while (v > 0) {
      enc.unshift(v & 0x7f);
      v >>= 7;
    }
    for (let j = 0; j < enc.length - 1; j++) enc[j] |= 0x80;
    out.push(...enc);
  }
  return derTlv(0x06, Buffer.from(out));
}

const DER_NULL = Buffer.from([0x05, 0x00]);
const OID_SHA256_RSA = derOid([1, 2, 840, 113549, 1, 1, 11]);
const SIG_ALG_SHA256_RSA = derSeq(OID_SHA256_RSA, DER_NULL);
const OID_CN = derOid([2, 5, 4, 3]);
const OID_BASIC_CONSTRAINTS = derOid([2, 5, 29, 19]);
const OID_KEY_USAGE = derOid([2, 5, 29, 15]);
const OID_SAN = derOid([2, 5, 29, 17]);

/** @param {string} cn */
function derName(cn) {
  return derSeq(derSet(derSeq(OID_CN, derTlv(0x0c, Buffer.from(cn, 'utf8')))));
}

/** @param {Date} d */
function derTime(d) {
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  const y = d.getUTCFullYear();
  const body = `${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  if (y >= 1950 && y <= 2049) {
    return derTlv(0x17, Buffer.from(`${pad(y % 100)}${body}`, 'ascii'));
  }
  return derTlv(0x18, Buffer.from(`${String(y)}${body}`, 'ascii'));
}

/** @param {Buffer} der @returns {string} */
function toPem(der) {
  const b64 = der.toString('base64').replace(/(.{64})/g, '$1\n').trim();
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

/**
 * Create an X.509 v3 certificate in PEM format.
 * @param {{
 *   cn: string,
 *   issuerCn: string,
 *   subjectPublicKey: import('node:crypto').KeyObject,
 *   issuerPrivateKey: import('node:crypto').KeyObject,
 *   notBefore: Date,
 *   notAfter: Date,
 *   isCa: boolean,
 *   sanDns?: string,
 * }} opts
 */
function issueCert(opts) {
  const serial = randomBytes(8);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const spkiDer = /** @type {Buffer} */ (opts.subjectPublicKey.export({ type: 'spki', format: 'der' }));

  /** @type {Buffer[]} */
  const exts = [
    derSeq(
      OID_BASIC_CONSTRAINTS,
      derBool(true),
      derOctet(opts.isCa ? derSeq(derBool(true)) : derSeq()),
    ),
    derSeq(
      OID_KEY_USAGE,
      derBool(true),
      // digitalSignature = bit 0 (0x80); keyCertSign = bit 5 (0x04); cRLSign = bit 6 (0x02)
      derOctet(opts.isCa ? derBitStr(Buffer.from([0x06]), 1) : derBitStr(Buffer.from([0x80]), 7)),
    ),
  ];

  if (opts.sanDns) {
    exts.push(
      derSeq(
        OID_SAN,
        derOctet(derSeq(derTlv(0x82, Buffer.from(opts.sanDns, 'ascii')))),
      ),
    );
  }

  const tbs = derSeq(
    derTlv(0xa0, derInt(Buffer.from([2]))), // v3
    derInt(serial),
    SIG_ALG_SHA256_RSA,
    derName(opts.issuerCn),
    derSeq(derTime(opts.notBefore), derTime(opts.notAfter)),
    derName(opts.cn),
    spkiDer,
    derTlv(0xa3, derSeq(...exts)),
  );

  const signer = createSign('SHA256');
  signer.update(tbs);
  signer.end();
  const sig = signer.sign(opts.issuerPrivateKey);

  return toPem(derSeq(tbs, SIG_ALG_SHA256_RSA, derBitStr(sig, 0)));
}

/**
 * Generate a test Root CA -> Intermediate CA -> Leaf chain (and helpers for signing ASK bodies).
 * @param {{ nowMs?: number }} [opts]
 */
export function createTestAskPki(opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const day = 86_400_000;
  const notBefore = new Date(nowMs - 7 * day);
  const notAfter = new Date(nowMs + 30 * day);

  const rootKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const interKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const nonCaInterKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const leafKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rogueRootKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });

  const rootPem = issueCert({
    cn: 'QueueKindly Test Root CA',
    issuerCn: 'QueueKindly Test Root CA',
    subjectPublicKey: rootKeys.publicKey,
    issuerPrivateKey: rootKeys.privateKey,
    notBefore,
    notAfter,
    isCa: true,
  });

  const interPem = issueCert({
    cn: 'QueueKindly Test Intermediate CA',
    issuerCn: 'QueueKindly Test Root CA',
    subjectPublicKey: interKeys.publicKey,
    issuerPrivateKey: rootKeys.privateKey,
    notBefore,
    notAfter,
    isCa: true,
  });

  const nonCaInterPem = issueCert({
    cn: 'QueueKindly Test Non-CA Intermediate',
    issuerCn: 'QueueKindly Test Root CA',
    subjectPublicKey: nonCaInterKeys.publicKey,
    issuerPrivateKey: rootKeys.privateKey,
    notBefore,
    notAfter,
    isCa: false,
  });

  const validLeafPem = issueCert({
    cn: 'echo-api.amazon.com',
    issuerCn: 'QueueKindly Test Intermediate CA',
    subjectPublicKey: leafKeys.publicKey,
    issuerPrivateKey: interKeys.privateKey,
    notBefore,
    notAfter,
    isCa: false,
    sanDns: 'echo-api.amazon.com',
  });

  const wrongSanLeafPem = issueCert({
    cn: 'evil.example.invalid',
    issuerCn: 'QueueKindly Test Intermediate CA',
    subjectPublicKey: leafKeys.publicKey,
    issuerPrivateKey: interKeys.privateKey,
    notBefore,
    notAfter,
    isCa: false,
    sanDns: 'evil.example.invalid',
  });

  const expiredLeafPem = issueCert({
    cn: 'echo-api.amazon.com',
    issuerCn: 'QueueKindly Test Intermediate CA',
    subjectPublicKey: leafKeys.publicKey,
    issuerPrivateKey: interKeys.privateKey,
    notBefore: new Date(nowMs - 30 * day),
    notAfter: new Date(nowMs - day),
    isCa: false,
    sanDns: 'echo-api.amazon.com',
  });

  const nonCaChildLeafPem = issueCert({
    cn: 'echo-api.amazon.com',
    issuerCn: 'QueueKindly Test Non-CA Intermediate',
    subjectPublicKey: leafKeys.publicKey,
    issuerPrivateKey: nonCaInterKeys.privateKey,
    notBefore,
    notAfter,
    isCa: false,
    sanDns: 'echo-api.amazon.com',
  });

  const rogueRootPem = issueCert({
    cn: 'Rogue Untrusted Root CA',
    issuerCn: 'Rogue Untrusted Root CA',
    subjectPublicKey: rogueRootKeys.publicKey,
    issuerPrivateKey: rogueRootKeys.privateKey,
    notBefore,
    notAfter,
    isCa: true,
  });

  const rogueLeafPem = issueCert({
    cn: 'echo-api.amazon.com',
    issuerCn: 'Rogue Untrusted Root CA',
    subjectPublicKey: leafKeys.publicKey,
    issuerPrivateKey: rogueRootKeys.privateKey,
    notBefore,
    notAfter,
    isCa: false,
    sanDns: 'echo-api.amazon.com',
  });

  /** @param {Buffer | string} rawBody */
  function signBody(rawBody) {
    const s = createSign('RSA-SHA256');
    s.update(typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody);
    s.end();
    return s.sign(leafKeys.privateKey, 'base64');
  }

  return {
    rootPem,
    validChainPem: validLeafPem + interPem,
    wrongSanChainPem: wrongSanLeafPem + interPem,
    expiredChainPem: expiredLeafPem + interPem,
    nonCaInterChainPem: nonCaChildLeafPem + nonCaInterPem,
    rogueChainPem: rogueLeafPem + rogueRootPem,
    signBody,
  };
}
