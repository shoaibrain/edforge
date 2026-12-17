/// <reference types="node" />
/**
 * Identity backfill — give every user a stable user id (#1785).
 *
 * The services key a user's rows by `custom:edforgeUserId`, falling back to the
 * token's `sub`. A user moved to a pool of their tenant's own gets a new `sub`,
 * so before any move each user must carry their current `sub` as
 * `custom:edforgeUserId`. This sets it where it is missing, and nothing else:
 * a value that is already there is never changed (one that differs from the
 * user's `sub` is reported as `differs`).
 *
 * Needs the `edforgeUserId` custom attribute on the pool
 * (`tenant-template-stack-basic`, identity-provider.ts) deployed first.
 *
 * Modes:
 *   (default) dry run: prints the plan, changes nothing.
 *   --apply   runs AdminUpdateUserAttributes for each planned user and writes
 *             a run log of exactly what it set.
 *   --undo <run-log.json>  deletes the attribute for exactly the users that run log set.
 *
 * Usage (dry run by default; --apply only after the owner approves it for that pool):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-backfill-stable-user-id.ts \
 *     --user-pool-id <pool> --region <region> [--apply | --undo <run-log.json>]
 *
 * Output: the plan as CSV on stdout, counts on stderr. The run log and stdout
 * carry user names: they go to ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys},
 * never into the repository. Exit 0 nothing to do or all done, 2 dry run with
 * planned changes, 1 error.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  AdminDeleteUserAttributesCommand,
  AdminUpdateUserAttributesCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';

export const STABLE_USER_ID_ATTRIBUTE = 'custom:edforgeUserId';

export interface PoolUser {
  username: string;
  sub?: string;
  stableId?: string;
}

export interface Assignment {
  username: string;
  value: string;
}

export type SkipReason = 'no-sub' | 'already-set' | 'differs';

export interface Plan {
  set: Assignment[];
  skipped: Array<{ username: string; reason: SkipReason }>;
}

/** Which users get `custom:edforgeUserId = sub`. Pure. */
export function planBackfill(users: PoolUser[]): Plan {
  const plan: Plan = { set: [], skipped: [] };
  for (const user of users) {
    const stable = user.stableId?.trim();
    if (!user.sub) plan.skipped.push({ username: user.username, reason: 'no-sub' });
    else if (stable === user.sub) plan.skipped.push({ username: user.username, reason: 'already-set' });
    else if (stable) plan.skipped.push({ username: user.username, reason: 'differs' });
    else plan.set.push({ username: user.username, value: user.sub });
  }
  return plan;
}

export interface RunLog {
  runId: string;
  userPoolId: string;
  startedAt: string;
  set: Assignment[];
}

export interface Args {
  userPoolId: string;
  region: string;
  apply: boolean;
  undo?: string;
  logDir: string;
}

export function parseArgs(argv: string[], env: Record<string, string | undefined> = process.env): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const userPoolId = get('--user-pool-id');
  const region = get('--region');
  if (!userPoolId || !region) throw new Error('Pass --user-pool-id and --region');
  const args: Args = {
    userPoolId,
    region,
    apply: argv.includes('--apply'),
    undo: get('--undo'),
    logDir: get('--log-dir') ?? env.EDFORGE_DEPLOY_LOG_DIR ?? '/tmp/edforge-deploys',
  };
  if (args.apply && args.undo) throw new Error('Pass --apply or --undo, not both');
  return args;
}

export interface CognitoLike {
  send(command: unknown): Promise<any>;
}

export async function listPoolUsers(cognito: CognitoLike, userPoolId: string): Promise<PoolUser[]> {
  const users: PoolUser[] = [];
  let token: string | undefined;
  do {
    const page = await cognito.send(new ListUsersCommand({ UserPoolId: userPoolId, PaginationToken: token }));
    for (const u of page.Users ?? []) {
      const attr = (name: string) => u.Attributes?.find((a: { Name?: string }) => a.Name === name)?.Value;
      users.push({ username: u.Username, sub: attr('sub'), stableId: attr(STABLE_USER_ID_ATTRIBUTE) });
    }
    token = page.PaginationToken;
  } while (token);
  return users;
}

/** Sets each planned value; the run log is written before the first change and after each one. */
export async function applyPlan(cognito: CognitoLike, userPoolId: string, plan: Plan, logFile: string, now = new Date()): Promise<RunLog> {
  const log: RunLog = { runId: path.basename(logFile, '.json'), userPoolId, startedAt: now.toISOString(), set: [] };
  const write = () => fs.writeFileSync(logFile, JSON.stringify(log, null, 2), { mode: 0o600 });
  write();
  for (const a of plan.set) {
    await cognito.send(new AdminUpdateUserAttributesCommand({
      UserPoolId: userPoolId,
      Username: a.username,
      UserAttributes: [{ Name: STABLE_USER_ID_ATTRIBUTE, Value: a.value }],
    }));
    log.set.push(a);
    write();
  }
  return log;
}

/** Deletes the attribute for exactly the users the run log set, on the pool the log names. */
export async function undoRun(cognito: CognitoLike, userPoolId: string, log: RunLog): Promise<number> {
  if (log.userPoolId !== userPoolId) throw new Error(`Run log is for pool ${log.userPoolId}, not ${userPoolId}`);
  let n = 0;
  for (const a of log.set) {
    await cognito.send(new AdminDeleteUserAttributesCommand({
      UserPoolId: userPoolId,
      Username: a.username,
      UserAttributeNames: [STABLE_USER_ID_ATTRIBUTE],
    }));
    n += 1;
  }
  return n;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const cognito = new CognitoIdentityProviderClient({ region: args.region });
  if (args.undo) {
    const log = JSON.parse(fs.readFileSync(args.undo, 'utf8')) as RunLog;
    const n = await undoRun(cognito, args.userPoolId, log);
    console.error(`undone: ${n}`);
    return 0;
  }
  const plan = planBackfill(await listPoolUsers(cognito, args.userPoolId));
  console.log('username,action');
  for (const a of plan.set) console.log(`${a.username},set`);
  for (const s of plan.skipped) console.log(`${s.username},${s.reason}`);
  const counts = plan.skipped.reduce<Record<string, number>>((acc, s) => ({ ...acc, [s.reason]: (acc[s.reason] ?? 0) + 1 }), {});
  console.error(`planned: ${plan.set.length} ${JSON.stringify(counts)}`);
  if (!args.apply) return plan.set.length > 0 ? 2 : 0;
  fs.mkdirSync(args.logDir, { recursive: true, mode: 0o700 });
  const logFile = path.join(args.logDir, `stable-user-id-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const log = await applyPlan(cognito, args.userPoolId, plan, logFile);
  console.error(`set: ${log.set.length}; run log: ${logFile}`);
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
