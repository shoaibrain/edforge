/**
 * #1798 — the owner creates the platform's web push key pair, once per
 * environment. It is written straight into SSM Parameter Store as a
 * SecureString (standard tier, AWS managed key: no per-secret charge) and the
 * private half is never printed. Only the public key is shown.
 *
 *   AWS_PROFILE=<operator profile> AWS_REGION=<region> npx tsx scripts/messaging/create-vapid-key.ts
 *
 * There is no overwrite: the key is what every browser subscription is bound
 * to, so replacing it silently stops every pushed device until each person
 * subscribes again. If the parameter exists the script says so and stops.
 * The push sender reads this parameter; until it exists, push is `skipped`
 * (`push_not_configured`) and the in-app inbox is unaffected.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateVapidKeyPair } from '../../server/application/microservices/academics/src/messaging/push/web-push';
import { VAPID_PARAM_NAME } from '../../server/application/microservices/academics/src/messaging/push/vapid-keys';

export function putParameterInput(pair: { publicKey: string; privateKey: string }): string {
  return JSON.stringify({
    Name: VAPID_PARAM_NAME,
    Type: 'SecureString',
    Tier: 'Standard',
    Description: 'EdForge web push (VAPID) key pair',
    Value: JSON.stringify(pair),
  });
}

export function main(): number {
  const pair = generateVapidKeyPair();
  // The value goes to the AWS CLI through a private temp file (mode 0600 in a 0700 directory), never on
  // the command line or the screen. /dev/stdin is refused by the CLI's file reader on macOS.
  const dir = mkdtempSync(join(tmpdir(), 'edforge-vapid-'));
  const file = join(dir, 'put-parameter.json');
  let res: ReturnType<typeof spawnSync>;
  try {
    writeFileSync(file, putParameterInput(pair), { mode: 0o600 });
    res = spawnSync('aws', ['ssm', 'put-parameter', '--cli-input-json', `file://${file}`], { encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (res.status === 0) {
    console.log(`Created ${VAPID_PARAM_NAME}. Public key (safe to share): ${pair.publicKey}`);
    return 0;
  }
  if (/ParameterAlreadyExists/.test(String(res.stderr ?? ''))) {
    console.error(`${VAPID_PARAM_NAME} already exists. Not replaced: replacing it would stop every subscribed device.`);
    return 2;
  }
  console.error(String(res.stderr ?? '').split('\n').filter((l) => !/Value/i.test(l)).join('\n') || 'aws ssm put-parameter failed');
  return 1;
}

if (require.main === module) process.exit(main());
