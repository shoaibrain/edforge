import { createECDH, createCipheriv, createPrivateKey, createSign, hkdfSync, randomBytes } from 'crypto';

/**
 * Web Push with node's own crypto, no package: the message encryption of
 * RFC 8291 (`aes128gcm`, RFC 8188) and the VAPID identification of RFC 8292.
 * Pure functions; the network call lives in the push adapter.
 */
const b64 = (buf: Buffer): string => buf.toString('base64url');
const fromB64 = (s: string): Buffer => Buffer.from(s, 'base64url');

/** One record holds 4096 bytes: 16 for the tag and 1 for the delimiter leave this much for the message. */
export const MAX_PUSH_PLAINTEXT_BYTES = 4096 - 16 - 1;
const RECORD_SIZE = 4096;

export interface PushKeys {
  /** The browser's public key, base64url of a 65-byte uncompressed P-256 point. */
  p256dh: string;
  /** The browser's 16-byte auth secret, base64url. */
  auth: string;
}

/**
 * Encrypts `plaintext` for one browser subscription. `ephemeral` and `salt`
 * are only for tests; a send uses a fresh key pair and random salt.
 */
export function encryptPushPayload(
  keys: PushKeys,
  plaintext: Buffer,
  ephemeral?: { privateKey: Buffer; salt: Buffer },
): Buffer {
  if (plaintext.length > MAX_PUSH_PLAINTEXT_BYTES) throw new Error('push payload too large');
  const uaPublic = fromB64(keys.p256dh);
  const authSecret = fromB64(keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error('invalid p256dh key');
  if (authSecret.length !== 16) throw new Error('invalid auth secret');

  const ecdh = createECDH('prime256v1');
  if (ephemeral) ecdh.setPrivateKey(ephemeral.privateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = ephemeral?.salt ?? randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // 0x02 closes the only (last) record.
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([0x02])])), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

export interface VapidKeyPair {
  /** base64url of the 65-byte uncompressed public point: also what browsers subscribe with. */
  publicKey: string;
  /** base64url of the 32-byte private scalar. */
  privateKey: string;
}

/** A fresh VAPID key pair (P-256). */
export function generateVapidKeyPair(): VapidKeyPair {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64(ecdh.getPublicKey()), privateKey: b64(ecdh.getPrivateKey()) };
}

/** Max claim lifetime RFC 8292 allows is 24 hours; this keeps well inside. */
const VAPID_TTL_SECONDS = 12 * 3600;

/** The `Authorization` header value for a push to `endpoint`: `vapid t=<jwt>, k=<public key>`. */
export function vapidAuthorization(endpoint: string, subject: string, keys: VapidKeyPair, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const audience = new URL(endpoint).origin;
  const claims = { aud: audience, exp: nowSeconds + VAPID_TTL_SECONDS, sub: subject };
  const signingInput = `${b64(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))}.${b64(Buffer.from(JSON.stringify(claims)))}`;
  const point = fromB64(keys.publicKey);
  const key = createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x: b64(point.subarray(1, 33)), y: b64(point.subarray(33, 65)), d: keys.privateKey },
    format: 'jwk',
  });
  const signature = createSign('SHA256').update(signingInput).sign({ key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${signingInput}.${b64(signature)}, k=${keys.publicKey}`;
}
