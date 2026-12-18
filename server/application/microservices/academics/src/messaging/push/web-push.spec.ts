import { createDecipheriv, createECDH, createPublicKey, createVerify, hkdfSync } from 'crypto';
import { MAX_PUSH_PLAINTEXT_BYTES, encryptPushPayload, generateVapidKeyPair, vapidAuthorization } from './web-push';

const b = (s: string) => Buffer.from(s, 'base64url');

describe('encryptPushPayload', () => {
  // RFC 8291 appendix A: the worked example.
  it('reproduces the RFC 8291 example message byte for byte', () => {
    // The values below are the public RFC 8291 appendix A example, not credentials.
    const body = encryptPushPayload(
      { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' }, // gitleaks:allow
      Buffer.from('When I grow up, I want to be a watermelon'),
      { privateKey: b('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'), salt: b('DGv6ra1nlYgDCS1FRnbzlw') }, // gitleaks:allow
    );
    // The RFC prints the header, key and ciphertext as separate pieces; base64 of the whole body
    // shifts alignment at the joins, so compare the header+key start and the ciphertext+tag end.
    const text = body.toString('base64url');
    expect(text.startsWith('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A')).toBe(true);
    expect(text.endsWith('_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN')).toBe(true);
    expect(body.length).toBe(21 + 65 + 'When I grow up, I want to be a watermelon'.length + 1 + 16);
  });

  it('a browser holding the private key decrypts what a fresh send produced', () => {
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const auth = Buffer.from('0123456789abcdef');
    const message = Buffer.from(JSON.stringify({ title: 'Bus 4 is late', body: 'About 10 minutes' }));
    const out = encryptPushPayload({ p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') }, message);

    const salt = out.subarray(0, 16);
    expect(out.readUInt32BE(16)).toBe(4096);
    const idLen = out.readUInt8(20);
    const asPublic = out.subarray(21, 21 + idLen);
    const cipherText = out.subarray(21 + idLen);
    const shared = ua.computeSecret(asPublic);
    const ikm = Buffer.from(hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic]), 32));
    const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
    decipher.setAuthTag(cipherText.subarray(cipherText.length - 16));
    const plain = Buffer.concat([decipher.update(cipherText.subarray(0, cipherText.length - 16)), decipher.final()]);
    expect(plain.subarray(0, plain.length - 1).toString()).toBe(message.toString());
    expect(plain[plain.length - 1]).toBe(0x02);
  });

  it('refuses a payload over one record, and malformed browser keys', () => {
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const keys = { p256dh: ua.getPublicKey().toString('base64url'), auth: 'a'.repeat(22) };
    expect(() => encryptPushPayload(keys, Buffer.alloc(MAX_PUSH_PLAINTEXT_BYTES + 1))).toThrow('too large');
    expect(() => encryptPushPayload(keys, Buffer.alloc(MAX_PUSH_PLAINTEXT_BYTES))).not.toThrow();
    expect(() => encryptPushPayload({ ...keys, p256dh: 'AAAA' }, Buffer.from('x'))).toThrow('p256dh');
    expect(() => encryptPushPayload({ ...keys, auth: 'AAAA' }, Buffer.from('x'))).toThrow('auth');
  });
});

describe('vapidAuthorization', () => {
  it('signs an ES256 token for the endpoint origin that verifies against the public key', () => {
    const pair = generateVapidKeyPair();
    const now = 1_800_000_000;
    const header = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', 'https://www.edforge.app', pair, now);
    const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
    expect(m).not.toBeNull();
    const [, h, c, sig, k] = m!;
    expect(k).toBe(pair.publicKey);
    expect(JSON.parse(b(h).toString())).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(JSON.parse(b(c).toString())).toEqual({ aud: 'https://fcm.googleapis.com', exp: now + 12 * 3600, sub: 'https://www.edforge.app' });
    const point = b(pair.publicKey);
    const pub = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33, 65).toString('base64url') }, format: 'jwk' });
    expect(createVerify('SHA256').update(`${h}.${c}`).verify({ key: pub, dsaEncoding: 'ieee-p1363' }, b(sig))).toBe(true);
  });
});
