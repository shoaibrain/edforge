import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'crypto';

/**
 * #1858 B4 — the token a printed document's QR code carries, so anyone can
 * check that EdForge issued it. Binary, then base64url:
 *
 *   version (1) | key id (1) | document id (16, a UUID) | content hash (16) | Ed25519 signature (64)
 *
 * The signature covers the first 34 bytes. The content hash is the first 16
 * bytes of the SHA-256 of what the paper says (`docContentHash`), since the
 * PDF itself carries the code. The token names no tenant, school or person:
 * the verify page looks the document up by its id.
 */
export const DOC_VERIFY_VERSION = 1;
const HEAD = 2;
const ID = 16;
const HASH = 16;
const SIGNED = HEAD + ID + HASH;
const SIG = 64;

export interface DocVerifyClaims {
  /** The issued document's id (a UUID). */
  documentId: string;
  /** First 16 bytes of the content SHA-256, as 32 hex characters. */
  contentHash: string;
  keyId: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function uuidBytes(id: string): Buffer {
  if (!UUID.test(id)) throw new Error('doc-verify: document id must be a lowercase UUID');
  return Buffer.from(id.replace(/-/g, ''), 'hex');
}

function uuidOf(bytes: Buffer): string {
  const h = bytes.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => [k, canonical((value as Record<string, unknown>)[k])]));
  }
  return value;
}

/** SHA-256 (hex) of a document's printed content, independent of key order. */
export function docContentHash(content: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(content))).digest('hex');
}

/** The first 16 bytes of a hex SHA-256, as the token carries them. */
export function shortHash(sha256Hex: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256Hex)) throw new Error('doc-verify: sha256 must be 64 lowercase hex characters');
  return sha256Hex.slice(0, HASH * 2);
}

export function signDocToken(documentId: string, sha256Hex: string, keyId: number, privateKey: KeyObject): string {
  if (!Number.isInteger(keyId) || keyId < 0 || keyId > 255) throw new Error('doc-verify: key id must be 0..255');
  const body = Buffer.concat([
    Buffer.from([DOC_VERIFY_VERSION, keyId]),
    uuidBytes(documentId),
    Buffer.from(shortHash(sha256Hex), 'hex'),
  ]);
  return Buffer.concat([body, sign(null, body, privateKey)]).toString('base64url');
}

/**
 * The claims of a genuine token, or null for anything else: wrong length,
 * unknown version or key, or a signature that does not match.
 */
export function verifyDocToken(token: string, publicKeys: ReadonlyMap<number, KeyObject>): DocVerifyClaims | null {
  if (typeof token !== 'string' || token.length > 200 || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  const raw = Buffer.from(token, 'base64url');
  if (raw.length !== SIGNED + SIG || raw[0] !== DOC_VERIFY_VERSION) return null;
  const key = publicKeys.get(raw[1]);
  if (!key) return null;
  const body = raw.subarray(0, SIGNED);
  let ok = false;
  try {
    ok = verify(null, body, key, raw.subarray(SIGNED));
  } catch {
    return null;
  }
  if (!ok) return null;
  return {
    keyId: raw[1],
    documentId: uuidOf(raw.subarray(HEAD, HEAD + ID)),
    contentHash: raw.subarray(HEAD + ID, SIGNED).toString('hex'),
  };
}

/** DynamoDB key of the public lookup row in the platform table. */
export const docVerifyRowKey = (issuedDocumentId: string) => ({ pk: `DOC_VERIFY#${issuedDocumentId}`, sk: 'DOC' as const });

/** What the lookup row stores; `tenantId` and `contentHash` never leave the service. */
export interface DocVerifyRow {
  pk: string;
  sk: 'DOC';
  tenantId: string;
  schoolName: string;
  /** The letterhead address and colour, for the head of the public check. */
  schoolAddress?: string[];
  schoolColor?: string;
  documentType: string;
  issuedOn: string;
  duplicateNumber?: number;
  /** The number printed on the paper (serial or card number), so the checker can match it. */
  paperNumber?: string;
  /** First name and the family name's initial, as `shortHolderName` makes it; never the full name. */
  holderName?: string;
  /** Last day the paper is good for (YYYY-MM-DD); after it the check reads as run out. */
  validUntil?: string;
  status: 'valid' | 'revoked';
  contentHash: string;
  updatedAt: string;
}

/**
 * The holder's name as the public check shows it: the first given name and
 * the family name's initial ("Sita T."). The full name never leaves the
 * tenant; a missing family name leaves the given name alone.
 */
export function shortHolderName(givenName: string | undefined, familyName: string | undefined): string | undefined {
  const first = givenName?.trim().split(/\s+/)[0];
  const initial = familyName?.trim() ? Array.from(familyName.trim())[0].toLocaleUpperCase() : undefined;
  if (!first) return undefined;
  return initial ? `${first} ${initial}.` : first;
}

/** The address a QR code opens: the public verify page plus the token. */
export function docVerifyUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/verify/${token}`;
}

export interface DocVerifySigning {
  keyId: number;
  key: KeyObject;
  /** The public verify page's origin, which the QR code opens. */
  baseUrl: string;
}

export interface DocVerifyKeySource {
  /** SSM SecureString: `{ "keyId": n, "privateKeyPem": "...", "baseUrl": "https://..." }`. Only issuing services read it. */
  signingParam?: string;
  /** SSM String: `{ "<keyId>": "<public key PEM>", ... }`, every key still accepted. */
  publicParam?: string;
  client?: Pick<SSMClient, 'send'>;
  ttlMs?: number;
  now?: () => number;
}

/**
 * Loads the signing key and the accepted public keys from SSM, cached for
 * five minutes. Rotation: add the new public key, then switch the signing
 * key; old papers keep verifying while their key stays in the public list.
 */
export class DocVerifyKeys {
  private readonly ttl: number;
  private readonly now: () => number;
  private client?: Pick<SSMClient, 'send'>;
  private signing?: { at: number; value: DocVerifySigning };
  private publics?: { at: number; value: Map<number, KeyObject> };

  constructor(private readonly source: DocVerifyKeySource = {}) {
    this.ttl = source.ttlMs ?? 5 * 60_000;
    this.now = source.now ?? Date.now;
    this.client = source.client;
  }

  async signingKey(): Promise<DocVerifySigning> {
    if (this.signing && this.now() - this.signing.at < this.ttl) return this.signing.value;
    const param = this.source.signingParam ?? process.env.DOC_VERIFY_SIGNING_KEY_PARAM;
    if (!param) throw new Error('doc-verify: no signing key parameter configured');
    const parsed = JSON.parse(await this.read(param, true)) as { keyId: number; privateKeyPem: string; baseUrl: string };
    const value = { keyId: parsed.keyId, key: createPrivateKey(parsed.privateKeyPem), baseUrl: parsed.baseUrl };
    if (value.key.asymmetricKeyType !== 'ed25519') throw new Error('doc-verify: signing key must be Ed25519');
    if (!/^https:\/\/[^\s/]+/.test(value.baseUrl ?? '')) throw new Error('doc-verify: baseUrl must be an https address');
    this.signing = { at: this.now(), value };
    return value;
  }

  async publicKeys(): Promise<Map<number, KeyObject>> {
    if (this.publics && this.now() - this.publics.at < this.ttl) return this.publics.value;
    const param = this.source.publicParam ?? process.env.DOC_VERIFY_PUBLIC_KEYS_PARAM;
    if (!param) throw new Error('doc-verify: no public key parameter configured');
    const parsed = JSON.parse(await this.read(param, false)) as Record<string, string>;
    const value = new Map<number, KeyObject>();
    for (const [id, pem] of Object.entries(parsed)) {
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType === 'ed25519') value.set(Number(id), key);
    }
    this.publics = { at: this.now(), value };
    return value;
  }

  private async read(name: string, decrypt: boolean): Promise<string> {
    this.client ??= new SSMClient({});
    const out = await this.client.send(new GetParameterCommand({ Name: name, WithDecryption: decrypt }));
    const value = out.Parameter?.Value;
    if (!value) throw new Error(`doc-verify: parameter ${name} is empty`);
    return value;
  }
}
