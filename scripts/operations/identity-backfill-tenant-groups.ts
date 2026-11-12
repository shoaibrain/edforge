/// <reference types="node" />
/**
 * Identity backfill — put every user in their tenant's Cognito group (FIN-1.7).
 *
 * S-01 defence in depth: the tenant-claim check (FIN-1.6, AUTH_CLAIM_CHECK)
 * compares a token's `custom:tenantId` with its `cognito:groups`. A user
 * created outside the tenant provisioner may be missing from the group
 * (group name = tenant id), and would be counted as a mismatch — and
 * refused once the check enforces (FIN-1.8). This adds the missing
 * memberships, and nothing else.
 *
 * Modes:
 *   (default) dry run: prints the plan, changes nothing.
 *   --apply   runs AdminAddUserToGroup for each planned membership and writes
 *             a run log of exactly what it added.
 *   --undo <run-log.json>  removes only the memberships that run log records.
 *
 * Input: the user pool (ListGroups, ListUsersInGroup, ListUsers), or
 * `--users-file <json>` (an array of { username, tenantId?, groups[] }) to
 * check a local list first. --apply and --undo always act on the pool.
 *
 * Usage (dry run by default; --apply only after the owner approves it for
 * that pool):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-backfill-tenant-groups.ts \
 *     --user-pool-id <pool> --region <region> [--tenant <tenantId>] [--apply]
 *
 * Output: the plan / changes as CSV on stdout, counts on stderr. The run log
 * and stdout carry user names and tenant ids: they go to
 * ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}, never into the repository.
 * Exit 0 nothing to do or all done, 2 dry run with planned changes, 1 error.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  AdminAddUserToGroupCommand,
  AdminRemoveUserFromGroupCommand,
  CognitoIdentityProviderClient,
  ListGroupsCommand,
  ListUsersCommand,
  ListUsersInGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';

export interface PoolUser {
  username: string;
  /** `custom:tenantId`. */
  tenantId?: string;
  groups: string[];
}

export interface Membership {
  username: string;
  group: string;
}

export type SkipReason = 'no-tenant-claim' | 'tenant-group-missing' | 'already-member' | 'other-tenant';

export interface Plan {
  add: Membership[];
  skipped: Array<{ username: string; reason: SkipReason }>;
}

/** Which memberships to add. Pure. */
export function planBackfill(users: PoolUser[], existingGroups: Set<string>, onlyTenant?: string): Plan {
  const plan: Plan = { add: [], skipped: [] };
  for (const user of users) {
    const tenantId = user.tenantId?.trim();
    if (!tenantId) plan.skipped.push({ username: user.username, reason: 'no-tenant-claim' });
    else if (onlyTenant && tenantId !== onlyTenant) plan.skipped.push({ username: user.username, reason: 'other-tenant' });
    else if (user.groups.includes(tenantId)) plan.skipped.push({ username: user.username, reason: 'already-member' });
    else if (!existingGroups.has(tenantId)) plan.skipped.push({ username: user.username, reason: 'tenant-group-missing' });
    else plan.add.push({ username: user.username, group: tenantId });
  }
  return plan;
}

export interface RunLog {
  runId: string;
  userPoolId: string;
  startedAt: string;
  added: Membership[];
}

export interface Args {
  userPoolId?: string;
  region?: string;
  tenant?: string;
  usersFile?: string;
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
  const args: Args = {
    userPoolId: get('--user-pool-id'),
    region: get('--region'),
    tenant: get('--tenant'),
    usersFile: get('--users-file'),
    apply: argv.includes('--apply'),
    undo: get('--undo'),
    logDir: get('--log-dir') ?? env.EDFORGE_DEPLOY_LOG_DIR ?? '/tmp/edforge-deploys',
  };
  if (args.apply && args.undo) throw new Error('Pass --apply or --undo, not both');
  if (args.usersFile && (args.apply || args.undo)) throw new Error('--users-file is for dry runs only');
  if (!args.usersFile && (!args.userPoolId || !args.region)) {
    throw new Error('Pass --user-pool-id and --region (or --users-file for a local dry run)');
  }
  return args;
}

/** Reads a local user list: [{ username, tenantId?, groups[] }]. */
export function readUsersFile(text: string): PoolUser[] {
  const raw = JSON.parse(text);
  if (!Array.isArray(raw)) throw new Error('users file must be a JSON array');
  return raw.map((u, i) => {
    if (typeof u?.username !== 'string') throw new Error(`users file entry ${i} has no username`);
    return { username: u.username, tenantId: u.tenantId, groups: Array.isArray(u.groups) ? u.groups : [] };
  });
}

export interface CognitoLike {
  send(command: unknown): Promise<any>;
}

/** Every user in the pool with `custom:tenantId` and the groups they belong to. */
export async function loadPool(cognito: CognitoLike, userPoolId: string): Promise<{ users: PoolUser[]; groups: Set<string> }> {
  const groups = new Set<string>();
  let next: string | undefined;
  do {
    const page = await cognito.send(new ListGroupsCommand({ UserPoolId: userPoolId, NextToken: next }));
    for (const g of page.Groups ?? []) if (g.GroupName) groups.add(g.GroupName);
    next = page.NextToken;
  } while (next);

  const membership = new Map<string, string[]>();
  for (const group of groups) {
    let token: string | undefined;
    do {
      const page = await cognito.send(new ListUsersInGroupCommand({ UserPoolId: userPoolId, GroupName: group, NextToken: token }));
      for (const u of page.Users ?? []) {
        if (!u.Username) continue;
        membership.set(u.Username, [...(membership.get(u.Username) ?? []), group]);
      }
      token = page.NextToken;
    } while (token);
  }

  const users: PoolUser[] = [];
  let pagination: string | undefined;
  do {
    const page = await cognito.send(new ListUsersCommand({ UserPoolId: userPoolId, PaginationToken: pagination }));
    for (const u of page.Users ?? []) {
      if (!u.Username) continue;
      const tenantId = (u.Attributes ?? []).find((a: { Name?: string }) => a.Name === 'custom:tenantId')?.Value;
      users.push({ username: u.Username, tenantId, groups: membership.get(u.Username) ?? [] });
    }
    pagination = page.PaginationToken;
  } while (pagination);
  return { users, groups };
}

/** Adds each membership; returns what was added, stopping at the first failure. */
export async function applyPlan(
  cognito: CognitoLike,
  userPoolId: string,
  add: Membership[],
  onAdded: (m: Membership) => void,
): Promise<Membership[]> {
  const done: Membership[] = [];
  for (const m of add) {
    await cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: userPoolId, Username: m.username, GroupName: m.group }));
    done.push(m);
    onAdded(m);
  }
  return done;
}

export async function undoRun(cognito: CognitoLike, log: RunLog, userPoolId: string): Promise<Membership[]> {
  if (log.userPoolId !== userPoolId) throw new Error(`run log is for pool ${log.userPoolId}, not ${userPoolId}`);
  const removed: Membership[] = [];
  for (const m of log.added) {
    await cognito.send(new AdminRemoveUserFromGroupCommand({ UserPoolId: userPoolId, Username: m.username, GroupName: m.group }));
    removed.push(m);
  }
  return removed;
}

function csv(values: string[]): string {
  return values.map((v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(',');
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const cognito = args.usersFile ? undefined : new CognitoIdentityProviderClient({ region: args.region });

  if (args.undo) {
    const log = JSON.parse(fs.readFileSync(args.undo, 'utf8')) as RunLog;
    const removed = await undoRun(cognito!, log, args.userPoolId!);
    console.log(csv(['action', 'username', 'group']));
    for (const m of removed) console.log(csv(['removed', m.username, m.group]));
    process.stderr.write(`[tenant-groups] undo of run ${log.runId}: removed=${removed.length}\n`);
    return 0;
  }

  const { users, groups } = args.usersFile
    ? (() => {
        const list = readUsersFile(fs.readFileSync(args.usersFile, 'utf8'));
        return { users: list, groups: new Set(list.flatMap((u) => [...u.groups, ...(u.tenantId ? [u.tenantId] : [])])) };
      })()
    : await loadPool(cognito!, args.userPoolId!);
  const plan = planBackfill(users, groups, args.tenant);

  const counts = plan.skipped.reduce<Record<string, number>>((acc, s) => ({ ...acc, [s.reason]: (acc[s.reason] ?? 0) + 1 }), {});
  const summary = `users=${users.length} toAdd=${plan.add.length} ` + Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ');

  if (!args.apply) {
    console.log(csv(['action', 'username', 'group']));
    for (const m of plan.add) console.log(csv(['would-add', m.username, m.group]));
    process.stderr.write(`[tenant-groups] DRY RUN ${summary}\n`);
    return plan.add.length === 0 ? 0 : 2;
  }

  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  fs.mkdirSync(args.logDir, { recursive: true });
  const logPath = path.join(args.logDir, `tenant-groups-backfill-${runId}.json`);
  const log: RunLog = { runId, userPoolId: args.userPoolId!, startedAt: new Date().toISOString(), added: [] };
  const save = () => fs.writeFileSync(logPath, JSON.stringify(log, null, 2));
  save();
  console.log(csv(['action', 'username', 'group']));
  await applyPlan(cognito!, args.userPoolId!, plan.add, (m) => {
    log.added.push(m);
    save();
    console.log(csv(['added', m.username, m.group]));
  });
  process.stderr.write(`[tenant-groups] APPLIED ${summary} added=${log.added.length} runLog=${logPath}\n`);
  return 0;
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      process.stderr.write(`[tenant-groups] FATAL: ${(e as Error)?.message ?? e}\n`);
      process.exit(1);
    });
}
