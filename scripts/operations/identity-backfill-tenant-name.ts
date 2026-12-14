/// <reference types="node" />
/**
 * Identity backfill: set `custom:tenantName` on one tenant's logins (#1732).
 *
 * Logins created through `POST /users` before #1731 carry no
 * `custom:tenantName`. The provisioned admin has it, and so do logins
 * created since #1731. This sets it from the tenant's METADATA `name`, for
 * one tenant per run, on logins whose `custom:tenantId` names that tenant.
 * A login that already carries a different name is reported but left
 * unchanged.
 *
 * Modes:
 *   (default) dry run: prints counts and changes nothing.
 *   --apply   runs AdminUpdateUserAttributes for each planned login, and
 *             writes a run log of exactly what it set.
 *   --undo <run-log.json>  removes the attribute from the logins that run log
 *             records, and from no others.
 *
 * Usage (a production write: the owner runs --apply after reading the dry run):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-backfill-tenant-name.ts \
 *     --user-pool-id <pool> --region <region> --identity-table <table> --tenant <tenantId> \
 *     [--apply | --undo <run-log.json>] [--list]
 *
 * Output: counts on stdout. `--list` also prints each planned login as CSV.
 * Run logs carry user names, so they go to
 * ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}, never into the repository.
 * Exit codes: 0 nothing to do or all done; 2 dry run with planned changes; 1 error.
 */

import * as fs from 'fs';
import * as path from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  AdminDeleteUserAttributesCommand,
  AdminUpdateUserAttributesCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';

export interface PoolLogin {
  username: string;
  tenantId?: string;
  tenantName?: string;
}

export type SkipReason = 'other-tenant' | 'already-set' | 'different-name';

export interface Plan {
  set: string[];
  skipped: Array<{ username: string; reason: SkipReason }>;
}

/** Which logins get the name. Pure. */
export function planTenantName(logins: PoolLogin[], tenantId: string, tenantName: string): Plan {
  const plan: Plan = { set: [], skipped: [] };
  for (const login of logins) {
    if (login.tenantId?.trim() !== tenantId) plan.skipped.push({ username: login.username, reason: 'other-tenant' });
    else if (!login.tenantName?.trim()) plan.set.push(login.username);
    else if (login.tenantName === tenantName) plan.skipped.push({ username: login.username, reason: 'already-set' });
    else plan.skipped.push({ username: login.username, reason: 'different-name' });
  }
  return plan;
}

/** Counts by outcome, the dry run's whole output unless --list. */
export function summarize(plan: Plan): Record<string, number> {
  const counts: Record<string, number> = { toSet: plan.set.length, 'already-set': 0, 'different-name': 0 };
  for (const s of plan.skipped) if (s.reason !== 'other-tenant') counts[s.reason]++;
  return counts;
}

export interface Args {
  userPoolId: string;
  region: string;
  identityTable: string;
  tenant: string;
  apply: boolean;
  undo?: string;
  list: boolean;
  logDir: string;
}

export function parseArgs(argv: string[], env: Record<string, string | undefined> = process.env): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  const need = (flag: string): string => {
    const v = get(flag);
    if (!v) throw new Error(`${flag} is required`);
    return v;
  };
  const apply = argv.includes('--apply');
  const undo = get('--undo');
  if (apply && undo) throw new Error('--apply and --undo cannot be combined');
  return {
    userPoolId: need('--user-pool-id'),
    region: need('--region'),
    identityTable: need('--identity-table'),
    tenant: need('--tenant'),
    apply,
    undo,
    list: argv.includes('--list'),
    logDir: env.EDFORGE_DEPLOY_LOG_DIR || '/tmp/edforge-deploys',
  };
}

export interface CognitoLike {
  send(command: unknown): Promise<any>;
}
export interface DocClientLike {
  send(command: unknown): Promise<any>;
}

/** The tenant's METADATA name; refuses a tenant with none. */
export async function readTenantName(doc: DocClientLike, table: string, tenantId: string): Promise<string> {
  const res = await doc.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: 'METADATA' }, ConsistentRead: true }));
  const name = (res?.Item?.name as string | undefined)?.trim();
  if (!name) throw new Error('the tenant has no METADATA row with a name; nothing to copy');
  return name;
}

/** Every login of the pool (all pages), with its tenant claims. */
export async function loadLogins(cognito: CognitoLike, userPoolId: string): Promise<PoolLogin[]> {
  const logins: PoolLogin[] = [];
  let token: string | undefined;
  do {
    const page = await cognito.send(new ListUsersCommand({ UserPoolId: userPoolId, PaginationToken: token }));
    for (const u of page.Users ?? []) {
      const attr = (name: string) => (u.Attributes ?? []).find((a: { Name?: string }) => a.Name === name)?.Value as string | undefined;
      logins.push({ username: u.Username, tenantId: attr('custom:tenantId'), tenantName: attr('custom:tenantName') });
    }
    token = page.PaginationToken;
  } while (token);
  return logins;
}

export async function applyPlan(
  cognito: CognitoLike, userPoolId: string, usernames: string[], tenantName: string, onEach: (username: string) => void,
): Promise<void> {
  for (const username of usernames) {
    await cognito.send(new AdminUpdateUserAttributesCommand({
      UserPoolId: userPoolId, Username: username, UserAttributes: [{ Name: 'custom:tenantName', Value: tenantName }],
    }));
    onEach(username);
  }
}

export interface RunLog {
  runId: string;
  userPoolId: string;
  tenantId: string;
  startedAt: string;
  set: string[];
}

/** Removes the attribute only from the logins the run log records, and only where it still holds the value that run set. */
export async function undoRun(cognito: CognitoLike, log: RunLog, userPoolId: string, tenantId: string, current: PoolLogin[], tenantName: string): Promise<string[]> {
  if (log.userPoolId !== userPoolId || log.tenantId !== tenantId) throw new Error('the run log is for another pool or tenant');
  const byName = new Map(current.map((l) => [l.username, l]));
  const removed: string[] = [];
  for (const username of log.set) {
    if (byName.get(username)?.tenantName !== tenantName) continue;
    await cognito.send(new AdminDeleteUserAttributesCommand({ UserPoolId: userPoolId, Username: username, UserAttributeNames: ['custom:tenantName'] }));
    removed.push(username);
  }
  return removed;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const cognito = new CognitoIdentityProviderClient({ region: args.region });
  const logins = await loadLogins(cognito, args.userPoolId);

  if (args.undo) {
    const log = JSON.parse(fs.readFileSync(args.undo, 'utf8')) as RunLog;
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
    const name = await readTenantName(doc, args.identityTable, args.tenant);
    const removed = await undoRun(cognito, log, args.userPoolId, args.tenant, logins, name);
    console.log(`[tenant-name] UNDO of run ${log.runId}: removed=${removed.length} of ${log.set.length}`);
    return 0;
  }

  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const name = await readTenantName(doc, args.identityTable, args.tenant);
  const plan = planTenantName(logins, args.tenant, name);
  const counts = summarize(plan);
  const summary = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ');
  if (args.list) {
    console.log('action,username');
    for (const u of plan.set) console.log(`${args.apply ? 'set' : 'would-set'},${u}`);
    for (const s of plan.skipped) if (s.reason === 'different-name') console.log(`skip-different-name,${s.username}`);
  }

  if (!args.apply) {
    console.log(`[tenant-name] DRY RUN ${summary}`);
    return plan.set.length === 0 ? 0 : 2;
  }

  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  fs.mkdirSync(args.logDir, { recursive: true });
  const logPath = path.join(args.logDir, `tenant-name-backfill-${runId}.json`);
  const log: RunLog = { runId, userPoolId: args.userPoolId, tenantId: args.tenant, startedAt: new Date().toISOString(), set: [] };
  const save = () => fs.writeFileSync(logPath, JSON.stringify(log, null, 2));
  save();
  await applyPlan(cognito, args.userPoolId, plan.set, name, (u) => {
    log.set.push(u);
    save();
  });
  console.log(`[tenant-name] APPLIED ${summary} set=${log.set.length} runLog=${logPath}`);
  return 0;
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      process.stderr.write(`[tenant-name] FATAL: ${(e as Error)?.message ?? e}\n`);
      process.exit(1);
    });
}
