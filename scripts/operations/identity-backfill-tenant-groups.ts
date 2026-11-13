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
 * DO NOT RUN, not even the dry run against a pool, before Sprint H (FIN-H.1,
 * FIN-H.2) has landed and its forensic check is clean. Until then a user's
 * own `custom:tenantId` cannot be trusted, and this would turn it into a
 * group membership.
 *
 * Cross-check: a membership is added only when the identity table holds a
 * USER row for the same user (its Cognito `sub`) in the tenant the claim
 * names. A claim with no such row is refused (`identity-mismatch`); a user
 * the identity table could not be read for is never added
 * (`identity-unchecked`).
 *
 * Modes:
 *   (default) dry run: prints the plan, changes nothing.
 *   --apply   runs AdminAddUserToGroup for each planned membership and writes
 *             a run log of exactly what it added.
 *   --undo <run-log.json>  removes only the memberships that run log records.
 *
 * Input: the user pool (ListGroups, ListUsersInGroup, ListUsers) plus the
 * identity table (`--identity-table`, GSI1 by email), or `--users-file
 * <json>` to check a local list first: `{ groups: string[], users: [{
 * username, sub?, tenantId?, groups[], identityTenantIds?[] }] }`. A bare
 * array of users is accepted too; the pool's groups are then the groups those
 * users belong to. --apply and --undo always act on the pool.
 *
 * Usage (dry run by default; --apply only after the owner approves it for
 * that pool):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-backfill-tenant-groups.ts \
 *     --user-pool-id <pool> --region <region> --identity-table <table> \
 *     [--tenant <tenantId>] [--apply]
 *
 * Output: the plan / changes as CSV on stdout, counts on stderr. The run log
 * and stdout carry user names and tenant ids: they go to
 * ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}, never into the repository.
 * Exit 0 nothing to do or all done, 2 dry run with planned changes, 1 error.
 */

import * as fs from 'fs';
import * as path from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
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
  /** Cognito `sub`: the identity table's `userId` / `cognitoSub`. */
  sub?: string;
  email?: string;
  /** `custom:tenantId`. */
  tenantId?: string;
  groups: string[];
  /** Tenants whose identity table holds a USER row for this user; undefined = not checked. */
  identityTenantIds?: string[];
}

export interface Membership {
  username: string;
  group: string;
}

export type SkipReason =
  | 'no-tenant-claim'
  | 'tenant-group-missing'
  | 'already-member'
  | 'other-tenant'
  | 'identity-unchecked'
  | 'identity-mismatch';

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
    else if (!user.identityTenantIds) plan.skipped.push({ username: user.username, reason: 'identity-unchecked' });
    else if (!user.identityTenantIds.includes(tenantId)) plan.skipped.push({ username: user.username, reason: 'identity-mismatch' });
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
  identityTable?: string;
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
    identityTable: get('--identity-table'),
    apply: argv.includes('--apply'),
    undo: get('--undo'),
    logDir: get('--log-dir') ?? env.EDFORGE_DEPLOY_LOG_DIR ?? '/tmp/edforge-deploys',
  };
  if (args.apply && args.undo) throw new Error('Pass --apply or --undo, not both');
  if (args.usersFile && (args.apply || args.undo)) throw new Error('--users-file is for dry runs only');
  if (!args.usersFile && (!args.userPoolId || !args.region)) {
    throw new Error('Pass --user-pool-id and --region (or --users-file for a local dry run)');
  }
  if (!args.usersFile && !args.undo && !args.identityTable) {
    throw new Error('Pass --identity-table: memberships are cross-checked against the identity table');
  }
  return args;
}

/**
 * Reads a local user list. The pool's groups are the file's `groups` or, for
 * a bare array, the groups its users belong to: never the users' own tenant
 * claims, so a claim naming a group that does not exist is reported.
 */
export function readUsersFile(text: string): { users: PoolUser[]; groups: Set<string> } {
  const raw = JSON.parse(text);
  const list = Array.isArray(raw) ? raw : raw?.users;
  if (!Array.isArray(list)) throw new Error('users file must be a JSON array or { groups, users }');
  const users = list.map((u: any, i: number): PoolUser => {
    if (typeof u?.username !== 'string') throw new Error(`users file entry ${i} has no username`);
    return {
      username: u.username,
      sub: u.sub,
      email: u.email,
      tenantId: u.tenantId,
      groups: Array.isArray(u.groups) ? u.groups : [],
      identityTenantIds: Array.isArray(u.identityTenantIds) ? u.identityTenantIds : undefined,
    };
  });
  const groups = Array.isArray(raw)
    ? new Set(users.flatMap((u) => u.groups))
    : new Set<string>(Array.isArray(raw.groups) ? raw.groups : []);
  return { users, groups };
}

export interface DocClientLike {
  send(command: unknown): Promise<any>;
}

/**
 * Fills `identityTenantIds` from the identity table: the tenants holding a
 * USER row with this email (GSI1 `EMAIL#…`) whose user id is the Cognito
 * `sub`. A user with no sub or no email, or whose lookup fails, stays
 * unchecked and is never added.
 */
export async function loadIdentityTenants(doc: DocClientLike, table: string, users: PoolUser[]): Promise<void> {
  for (const user of users) {
    if (!user.sub || !user.email) continue;
    try {
      const tenants: string[] = [];
      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await doc.send(
          new QueryCommand({
            TableName: table,
            IndexName: 'GSI1',
            KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :sk)',
            ExpressionAttributeValues: { ':pk': `EMAIL#${user.email.toLowerCase()}`, ':sk': 'TENANT#' },
            ExclusiveStartKey: startKey,
          }),
        );
        for (const row of page.Items ?? []) {
          if (row.entityType !== 'USER') continue;
          if (row.userId !== user.sub && row.cognitoSub !== user.sub) continue;
          if (typeof row.tenantId === 'string') tenants.push(row.tenantId);
        }
        startKey = page.LastEvaluatedKey;
      } while (startKey);
      user.identityTenantIds = tenants;
    } catch {
      user.identityTenantIds = undefined;
    }
  }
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
      const attr = (name: string) => (u.Attributes ?? []).find((a: { Name?: string }) => a.Name === name)?.Value;
      users.push({
        username: u.Username,
        sub: attr('sub'),
        email: attr('email'),
        tenantId: attr('custom:tenantId'),
        groups: membership.get(u.Username) ?? [],
      });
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
    ? readUsersFile(fs.readFileSync(args.usersFile, 'utf8'))
    : await loadPool(cognito!, args.userPoolId!);
  if (!args.usersFile) {
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
    await loadIdentityTenants(doc, args.identityTable!, users);
  }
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
