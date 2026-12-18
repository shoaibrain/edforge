import { GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { createECDH } from 'crypto';
import type { VapidKeyPair } from './web-push';

/**
 * The platform's VAPID key pair, one per environment, in SSM Parameter Store
 * as a SecureString (standard tier, the AWS managed key: no per-secret charge,
 * unlike Secrets Manager). The owner creates it once with
 * `scripts/messaging/create-vapid-key.ts`; a deploy never writes it. The
 * parameter holds `{"publicKey":"…","privateKey":"…"}`, both base64url.
 */
export const VAPID_PARAM_NAME = '/edforge/messaging/vapid';
/** Identifies the sender to push services: the platform's site, never a person's address. */
export const VAPID_SUBJECT = 'https://www.edforge.app';
const CACHE_MS = 10 * 60_000;

type SsmSend = Pick<SSMClient, 'send'>;

export function parseVapidKeyPair(raw: string): VapidKeyPair | null {
  try {
    const v = JSON.parse(raw) as Partial<VapidKeyPair>;
    if (typeof v.publicKey !== 'string' || typeof v.privateKey !== 'string') return null;
    const pub = Buffer.from(v.publicKey, 'base64url');
    const priv = Buffer.from(v.privateKey, 'base64url');
    if (pub.length !== 65 || pub[0] !== 0x04 || priv.length !== 32) return null;
    // The private scalar must belong to the public point, or every push would be refused.
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(priv);
    if (!ecdh.getPublicKey().equals(pub)) return null;
    return { publicKey: v.publicKey, privateKey: v.privateKey };
  } catch {
    return null;
  }
}

export class VapidKeyStore {
  private cached?: { at: number; keys: VapidKeyPair | null };

  constructor(
    private readonly ssm: SsmSend = new SSMClient({ region: process.env.AWS_REGION, maxAttempts: 3 }),
    private readonly now: () => number = Date.now,
  ) {}

  /** The key pair, or null when the owner has not created it (or it is malformed). Other SSM errors throw. */
  async get(): Promise<VapidKeyPair | null> {
    if (this.cached && this.now() - this.cached.at < CACHE_MS) return this.cached.keys;
    let keys: VapidKeyPair | null;
    try {
      const out = await this.ssm.send(new GetParameterCommand({ Name: VAPID_PARAM_NAME, WithDecryption: true }));
      keys = out.Parameter?.Value ? parseVapidKeyPair(out.Parameter.Value) : null;
    } catch (err) {
      if (err instanceof ParameterNotFound || (err as { name?: string } | null)?.name === 'ParameterNotFound') keys = null;
      else throw err;
    }
    this.cached = { at: this.now(), keys };
    return keys;
  }
}

/** One store per process: the key is read once per ten minutes, not per push. */
export const vapidKeyStore = new VapidKeyStore();
