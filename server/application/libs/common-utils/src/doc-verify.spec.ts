import { createHash, generateKeyPairSync } from 'crypto';
import { DocVerifyKeys, docContentHash, docVerifyUrl, signDocToken, verifyDocToken } from './doc-verify';

const id = '0b8e4f2a-6c1d-4e5f-9a7b-3c2d1e0f9a8b';
const sha = createHash('sha256').update('pdf bytes').digest('hex');
const a = generateKeyPairSync('ed25519');
const b = generateKeyPairSync('ed25519');

describe('doc-verify token', () => {
  const keys = new Map([[1, a.publicKey]]);

  it('round-trips the document id and the short hash', () => {
    const token = signDocToken(id, sha, 1, a.privateKey);
    expect(token).toMatch(/^[A-Za-z0-9_-]{131}$/);
    expect(verifyDocToken(token, keys)).toEqual({ keyId: 1, documentId: id, contentHash: sha.slice(0, 32) });
  });

  it('rejects a token signed by another key or under an unknown key id', () => {
    expect(verifyDocToken(signDocToken(id, sha, 1, b.privateKey), keys)).toBeNull();
    expect(verifyDocToken(signDocToken(id, sha, 2, a.privateKey), keys)).toBeNull();
  });

  it('rejects any changed byte', () => {
    const raw = Buffer.from(signDocToken(id, sha, 1, a.privateKey), 'base64url');
    for (const i of [0, 1, 5, 20, 40, 97]) {
      const bad = Buffer.from(raw);
      bad[i] ^= 1;
      expect(verifyDocToken(bad.toString('base64url'), keys)).toBeNull();
    }
  });

  it('rejects junk without throwing', () => {
    for (const t of ['', 'abc', 'x'.repeat(500), 'not base64!', undefined as unknown as string]) {
      expect(verifyDocToken(t, keys)).toBeNull();
    }
  });

  it('refuses a non-UUID id or a bad hash when signing', () => {
    expect(() => signDocToken('TC-2083-0001', sha, 1, a.privateKey)).toThrow();
    expect(() => signDocToken(id, 'abc', 1, a.privateKey)).toThrow();
    expect(() => signDocToken(id, sha, 300, a.privateKey)).toThrow();
  });

  it('hashes content the same whatever the key order, and drops undefined', () => {
    expect(docContentHash({ a: 1, b: { c: 2, d: undefined } })).toBe(docContentHash({ b: { c: 2 }, a: 1 }));
    expect(docContentHash({ a: 1 })).not.toBe(docContentHash({ a: 2 }));
  });

  it('builds the verify address', () => {
    expect(docVerifyUrl('https://example.test/', 'tok')).toBe('https://example.test/verify/tok');
  });
});

describe('DocVerifyKeys', () => {
  const pem = (k: typeof a) => ({
    priv: k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    pub: k.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  });

  it('loads and caches the signing key and every accepted public key', async () => {
    const send = jest.fn(async (cmd: { input: { Name: string; WithDecryption: boolean } }) => ({
      Parameter: {
        Value: cmd.input.Name === 'sign'
          ? JSON.stringify({ keyId: 2, privateKeyPem: pem(b).priv, baseUrl: 'https://verify.example.test' })
          : JSON.stringify({ 1: pem(a).pub, 2: pem(b).pub }),
      },
    }));
    let t = 0;
    const keys = new DocVerifyKeys({ signingParam: 'sign', publicParam: 'pub', client: { send } as never, now: () => t });
    const s = await keys.signingKey();
    expect(s.keyId).toBe(2);
    expect(s.baseUrl).toBe('https://verify.example.test');
    const token = signDocToken(id, sha, s.keyId, s.key);
    expect(verifyDocToken(token, await keys.publicKeys())?.documentId).toBe(id);
    expect(send.mock.calls[0][0].input).toEqual({ Name: 'sign', WithDecryption: true });
    expect(send.mock.calls[1][0].input).toEqual({ Name: 'pub', WithDecryption: false });
    await keys.signingKey();
    expect(send).toHaveBeenCalledTimes(2);
    t = 10 * 60_000;
    await keys.signingKey();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('refuses a signing key that is not Ed25519', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 });
    const send = jest.fn(async () => ({ Parameter: { Value: JSON.stringify({ keyId: 1, privateKeyPem: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }), baseUrl: 'https://verify.example.test' }) } }));
    await expect(new DocVerifyKeys({ signingParam: 's', client: { send } as never }).signingKey()).rejects.toThrow('Ed25519');
  });
});
