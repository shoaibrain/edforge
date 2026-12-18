/// <reference types="node" />
/**
 * Create or rotate the signing key for document QR verification (#1858 B4).
 *
 * Writes two SSM parameters:
 *   /edforge/doc-verify/signing-key  SecureString (aws/ssm key)
 *                                    {"keyId": n, "privateKeyPem": "...", "baseUrl": "https://..."}
 *                                    read only by the academics function, which prints the QR codes
 *   /edforge/doc-verify/public-keys  String {"<keyId>": "<public key PEM>", ...}
 *                                    read by the identity function, which answers the verify page
 *
 * Rotation keeps every earlier public key, so papers printed under an old key
 * keep verifying. `--retire <keyId>` drops one public key; papers it signed
 * stop verifying, so only do it for a key that leaked.
 *
 * Guardrails: dry-run by default (prints the plan, never a key); `--apply`
 * writes. The private key never touches disk or stdout.
 *
 * Usage:
 *   AWS_PROFILE=<profile> npx tsx scripts/operations/doc-verify-keys.ts \
 *     --base-url https://<app domain> [--retire <keyId>] [--apply] [--region <region>]
 */
import { generateKeyPairSync } from 'crypto';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

export const SIGNING_PARAM = '/edforge/doc-verify/signing-key';
export const PUBLIC_PARAM = '/edforge/doc-verify/public-keys';

export interface Plan {
  keyId: number;
  publicKeys: Record<string, string>;
  retired?: number;
}

/** The next key id and the public key list after adding `newPublicPem` (and dropping `retire`). */
export function planRotation(existing: Record<string, string>, newPublicPem: string, retire?: number): Plan {
  const ids = Object.keys(existing).map(Number).filter((n) => Number.isInteger(n));
  const keyId = ids.length ? Math.max(...ids) + 1 : 1;
  if (keyId > 255) throw new Error('key ids are exhausted (max 255)');
  const publicKeys = { ...existing, [String(keyId)]: newPublicPem };
  if (retire !== undefined) {
    if (!(String(retire) in existing)) throw new Error(`no public key ${retire} to retire`);
    delete publicKeys[String(retire)];
  }
  return { keyId, publicKeys, ...(retire !== undefined && { retired: retire }) };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const baseUrl = arg('base-url');
  if (!baseUrl || !/^https:\/\/[^\s/]+/.test(baseUrl)) throw new Error('--base-url https://<app domain> is required');
  const retireRaw = arg('retire');
  const retire = retireRaw === undefined ? undefined : Number(retireRaw);
  const apply = process.argv.includes('--apply');
  const ssm = new SSMClient({ region: arg('region') ?? process.env.AWS_REGION });

  let existing: Record<string, string> = {};
  try {
    const out = await ssm.send(new GetParameterCommand({ Name: PUBLIC_PARAM }));
    existing = JSON.parse(out.Parameter?.Value ?? '{}') as Record<string, string>;
  } catch (error) {
    if ((error as { name?: string }).name !== 'ParameterNotFound') throw error;
  }

  const pair = generateKeyPairSync('ed25519');
  const plan = planRotation(existing, pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), retire);
  console.error(`doc-verify keys: existing public keys ${Object.keys(existing).length}, new key id ${plan.keyId}` +
    `${plan.retired !== undefined ? `, retiring ${plan.retired}` : ''}, accepted after: ${Object.keys(plan.publicKeys).join(',')}`);
  if (!apply) {
    console.error('dry run: nothing written (add --apply)');
    return;
  }
  // Public list first: a paper signed with the new key must verify from its first print.
  await ssm.send(new PutParameterCommand({ Name: PUBLIC_PARAM, Type: 'String', Value: JSON.stringify(plan.publicKeys), Overwrite: true }));
  await ssm.send(new PutParameterCommand({
    Name: SIGNING_PARAM,
    Type: 'SecureString',
    Value: JSON.stringify({ keyId: plan.keyId, privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), baseUrl }),
    Overwrite: true,
  }));
  console.error('written: public keys, then signing key. New papers use the new key within five minutes.');
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(`doc-verify keys failed: ${(error as Error).message}`);
    process.exit(1);
  });
}
