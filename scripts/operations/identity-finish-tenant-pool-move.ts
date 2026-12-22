/// <reference types="node" />
/**
 * Finishes moving one tenant into its own user pool (#1785), after
 * identity-migrate-tenant-pool.ts has published it. The lazy trigger moves a
 * user only when they sign in or reset their password; this moves everyone
 * else, so identity can manage every user of the tenant in its own pool.
 *
 * NEVER run against a pilot tenant without the owner's explicit yes for that
 * tenant and window. Rehearse on Floci or the internal test tenant.
 *
 *   (default)       dry run: counts who is moved, who is not, and what each
 *                   mode would change; changes nothing.
 *   --apply         creates the tenant group in the tenant pool if missing,
 *                   creates each not-yet-moved user there with the same
 *                   username, attributes and stable id, a random password and
 *                   no email (they set their own with "Forgot password"), and
 *                   adds every user of the tenant pool to the tenant group.
 *   --retire-shared once every user is moved: disables their shared-pool
 *                   accounts, so the old password stops working there.
 *   --undo          re-enables the shared accounts this tool disabled. Once the
 *                   pool is rolled back (unpublished), it also deletes the
 *                   tenant-pool accounts this tool created; while the pool is
 *                   published those accounts may be in use, so they are kept.
 *
 * Nothing is ever deleted from the shared pool, and the tool sends no email.
 * Each change is written to the state file as it happens, so a re-run resumes.
 *
 * Usage:
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-finish-tenant-pool-move.ts \
 *     --tenant <tenantId> --region <region> [--apply | --retire-shared | --undo] [--confirm-tenant <tenantId>]
 *
 * Every mode but the dry run needs --confirm-tenant repeating the tenant id.
 * The state file goes to ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}
 * (mode 0600), never into the repository. Exit 0 done or nothing to do, 2 dry
 * run with changes planned, 3 a precondition failed, 1 error.
 */

import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminDisableUserCommand,
  AdminEnableUserCommand,
  AdminGetUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  CreateGroupCommand,
  GetGroupCommand,
  ListUsersCommand,
  ListUsersInGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { SSMClient } from '@aws-sdk/client-ssm';
import { publishTenantPool, tenantPoolOf, type Sender } from '../../server/lib/bootstrap-template/lambda/tenant-lifecycle/tenant-pool';
import { migratedAttributes } from '../../server/lib/bootstrap-template/lambda/tenant-lifecycle/user-migration';

export type Mode = 'dry-run' | 'apply' | 'retire-shared' | 'undo';

export interface Args {
  tenantId: string;
  region: string;
  mode: Mode;
  tenantStack: string;
  logDir: string;
}

const MODES = ['apply', 'retire-shared', 'undo'] as const;

export function parseArgs(argv: string[], env: Record<string, string | undefined> = process.env): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const tenantId = get('--tenant');
  const region = get('--region');
  if (!tenantId || !region) throw new Error('Pass --tenant and --region');
  const modes = MODES.filter((m) => argv.includes(`--${m}`));
  if (modes.length > 1) throw new Error('Pass at most one of --apply, --retire-shared, --undo');
  const mode: Mode = (modes[0] as Mode | undefined) ?? 'dry-run';
  if (mode !== 'dry-run' && get('--confirm-tenant') !== tenantId) throw new Error(`--${mode} needs --confirm-tenant ${tenantId}`);
  return {
    tenantId,
    region,
    mode,
    tenantStack: get('--tenant-stack') ?? 'tenant-template-stack-basic',
    logDir: get('--log-dir') ?? env.EDFORGE_DEPLOY_LOG_DIR ?? '/tmp/edforge-deploys',
  };
}

export interface State {
  tenantId: string;
  userPoolId?: string;
  createdGroup?: boolean;
  created: Array<{ username: string; at: string; passwordSet?: boolean }>;
  grouped: string[];
  disabled: string[];
}

export function statePath(logDir: string, tenantId: string): string {
  return path.join(logDir, `identity-finish-tenant-pool-move-${tenantId}.json`);
}

export function readState(file: string, tenantId: string): State {
  if (!fs.existsSync(file)) return { tenantId, created: [], grouped: [], disabled: [] };
  const state = JSON.parse(fs.readFileSync(file, 'utf8')) as State;
  if (state.tenantId !== tenantId) throw new Error(`${file} belongs to another tenant`);
  return state;
}

export function writeState(file: string, state: State): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/** A password nobody knows that meets any Cognito policy; the user replaces it with "Forgot password". */
export function unknownPassword(): string {
  return `${randomBytes(24).toString('base64url')}Aa1!`;
}

interface CognitoUser {
  Username?: string;
  Enabled?: boolean;
  UserLastModifiedDate?: Date | string;
  Attributes?: Array<{ Name: string; Value?: string }>;
}

const attrsOf = (u: CognitoUser): Record<string, string> => Object.fromEntries((u.Attributes ?? []).map((a) => [a.Name, a.Value ?? '']));

async function listAll(cognito: Sender, command: (token?: string) => unknown): Promise<CognitoUser[]> {
  const out: CognitoUser[] = [];
  let token: string | undefined;
  do {
    const page = await cognito.send(command(token));
    out.push(...(page.Users ?? []));
    token = page.NextToken;
  } while (token);
  return out;
}

export interface Facts {
  /** Enabled shared-pool users of the tenant, by username. */
  shared: Map<string, Record<string, string>>;
  /** Shared-pool accounts of the tenant that are disabled. */
  sharedDisabled: Set<string>;
  /** Users in the tenant group of the shared pool whose claim names another tenant. */
  foreign: number;
  tenantPoolUsers: Set<string>;
  tenantGroupMembers: Set<string>;
  tenantGroupExists: boolean;
}

export interface Plan {
  blockers: string[];
  toCreate: string[];
  toGroup: string[];
  toDisable: string[];
}

/** What the mode would change, given what exists. Pure. */
export function planFinish(mode: Mode, facts: Facts, state: State): Plan {
  const blockers: string[] = [];
  const toCreate = [...facts.shared.keys()].filter((u) => !facts.tenantPoolUsers.has(u));
  const moved = new Set([...facts.tenantPoolUsers, ...toCreate]);
  const toGroup = [...moved].filter((u) => !facts.tenantGroupMembers.has(u));
  const toDisable = [...facts.shared.keys()].filter((u) => facts.tenantPoolUsers.has(u));
  if (facts.foreign > 0) blockers.push(`${facts.foreign} user(s) in the tenant's shared-pool group carry another tenant's custom:tenantId; investigate before moving anyone`);
  const missingStableId = [...facts.shared.entries()].filter(([u, a]) => toCreate.includes(u) && !a['custom:edforgeUserId']).length;
  if (missingStableId > 0) blockers.push(`${missingStableId} user(s) to move have no custom:edforgeUserId: run identity-backfill-stable-user-id.ts first`);
  if (mode === 'retire-shared' && toCreate.length > 0) blockers.push(`${toCreate.length} user(s) are not in the tenant pool yet: run --apply first`);
  if (mode === 'undo') return { blockers: [], toCreate: [], toGroup: [], toDisable: [] };
  return {
    blockers,
    toCreate: mode === 'retire-shared' ? [] : toCreate,
    toGroup: mode === 'retire-shared' ? [] : toGroup,
    toDisable: mode === 'apply' ? [] : toDisable.filter((u) => !state.disabled.includes(u)),
  };
}

async function gatherFacts(cognito: Sender, tenantId: string, sharedPoolId: string, tenantPoolId: string): Promise<Facts> {
  const sharedUsers = await listAll(cognito, (t) => new ListUsersInGroupCommand({ UserPoolId: sharedPoolId, GroupName: tenantId, NextToken: t }));
  const shared = new Map<string, Record<string, string>>();
  const sharedDisabled = new Set<string>();
  let foreign = 0;
  for (const u of sharedUsers) {
    const attrs = attrsOf(u);
    if (attrs['custom:tenantId'] !== tenantId) foreign++;
    else if (u.Enabled === false) sharedDisabled.add(u.Username!);
    else shared.set(u.Username!, attrs);
  }
  const tenantPoolUsers = new Set((await listAll(cognito, (t) => new ListUsersCommand({ UserPoolId: tenantPoolId, PaginationToken: t }))).map((u) => u.Username!));
  let tenantGroupExists = true;
  let tenantGroupMembers = new Set<string>();
  try {
    await cognito.send(new GetGroupCommand({ UserPoolId: tenantPoolId, GroupName: tenantId }));
    tenantGroupMembers = new Set(
      (await listAll(cognito, (t) => new ListUsersInGroupCommand({ UserPoolId: tenantPoolId, GroupName: tenantId, NextToken: t }))).map((u) => u.Username!),
    );
  } catch (err) {
    if ((err as { name?: string }).name !== 'ResourceNotFoundException') throw err;
    tenantGroupExists = false;
  }
  return { shared, sharedDisabled, foreign, tenantPoolUsers, tenantGroupMembers, tenantGroupExists };
}

async function sharedPoolId(cfn: Sender, stack: string): Promise<string> {
  const res = await cfn.send(new DescribeStacksCommand({ StackName: stack }));
  const id = (res.Stacks?.[0]?.Outputs ?? []).find((o: { OutputKey: string }) => o.OutputKey === 'TenantUserpoolId')?.OutputValue;
  if (!id) throw new Error(`${stack} has no TenantUserpoolId output`);
  return id;
}

async function undo(cognito: Sender, sharedId: string, tenantPoolId: string, published: boolean, state: State, file: string, out: (l: string) => void): Promise<void> {
  for (const username of [...state.disabled]) {
    await cognito.send(new AdminEnableUserCommand({ UserPoolId: sharedId, Username: username }));
    state.disabled = state.disabled.filter((u) => u !== username);
    writeState(file, state);
  }
  if (published && state.created.length) {
    out(`kept ${state.created.length} account(s) this tool created: the pool is still published, so they may be in use. Roll the pool back first, then run --undo again to delete them.`);
    return;
  }
  for (const entry of [...state.created]) {
    let user: CognitoUser | undefined;
    try {
      user = await cognito.send(new AdminGetUserCommand({ UserPoolId: tenantPoolId, Username: entry.username }));
    } catch (err) {
      if ((err as { name?: string }).name !== 'UserNotFoundException') throw err;
    }
    const changed = user?.UserLastModifiedDate && new Date(user.UserLastModifiedDate).getTime() > new Date(entry.at).getTime() + 60_000;
    if (changed) {
      out(`kept: ${entry.username} changed since this tool created it (likely set their own password)`);
      continue;
    }
    if (user) await cognito.send(new AdminDeleteUserCommand({ UserPoolId: tenantPoolId, Username: entry.username }));
    state.created = state.created.filter((c) => c.username !== entry.username);
    writeState(file, state);
  }
}

export async function run(args: Args, clients: { cognito: Sender; ssm: Sender; cfn: Sender }, out: (line: string) => void): Promise<number> {
  const file = statePath(args.logDir, args.tenantId);
  const state = readState(file, args.tenantId);
  const sharedId = await sharedPoolId(clients.cfn, args.tenantStack);
  const pool = await tenantPoolOf(clients.ssm, args.tenantId);
  const tenantPoolId = pool?.userPoolId ?? state.userPoolId;
  if (!tenantPoolId) {
    out('BLOCKED: the tenant has no published pool; run identity-migrate-tenant-pool.ts --apply and --publish first');
    return 3;
  }
  if (state.userPoolId && state.userPoolId !== tenantPoolId) throw new Error(`${file} was written for another pool`);

  if (args.mode === 'undo') {
    out(`will re-enable ${state.disabled.length} shared account(s)${pool ? '' : ` and delete up to ${state.created.length} account(s) this tool created`}`);
    const retired = state.disabled.length > 0;
    await undo(clients.cognito, sharedId, tenantPoolId, Boolean(pool), state, file, out);
    if (pool && retired && !pool.migrating) {
      await publishTenantPool(clients.ssm, args.tenantId, { userPoolId: pool.userPoolId, appClientId: pool.appClientId, migrating: true });
      out('marked the tenant pool as migrating again');
    }
    out(`done; state in ${file}`);
    return 0;
  }
  if (!pool) {
    out('BLOCKED: the tenant pool is not published (rolled back?); only --undo runs now');
    return 3;
  }

  const facts = await gatherFacts(clients.cognito, args.tenantId, sharedId, tenantPoolId);
  const plan = planFinish(args.mode, facts, state);
  const moved = [...facts.shared.keys()].filter((u) => facts.tenantPoolUsers.has(u)).length;
  out(`shared-pool users of the tenant: ${facts.shared.size} enabled (${moved} already in the tenant pool), ${facts.sharedDisabled.size} disabled`);
  out(`tenant pool: ${facts.tenantPoolUsers.size} user(s); tenant group ${facts.tenantGroupExists ? `has ${facts.tenantGroupMembers.size}` : 'missing'}`);
  for (const b of plan.blockers) out(`BLOCKED: ${b}`);
  const verb = args.mode === 'dry-run' ? 'would' : 'will';
  if (plan.toCreate.length) out(`${verb}: create ${plan.toCreate.length} user(s) in the tenant pool (no email; they use "Forgot password")`);
  if (!facts.tenantGroupExists && args.mode !== 'retire-shared') out(`${verb}: create the tenant group in the tenant pool`);
  if (plan.toGroup.length) out(`${verb}: add ${plan.toGroup.length} user(s) to the tenant group`);
  if (args.mode !== 'apply' && plan.toDisable.length) out(`${args.mode === 'dry-run' ? 'then --retire-shared would' : 'will'}: disable ${plan.toDisable.length} moved user(s) in the shared pool`);
  if (args.mode !== 'apply' && pool.migrating) out(`${args.mode === 'dry-run' ? 'then --retire-shared would' : 'will'}: clear the migrating mark, so sign-in goes back to SRP`);
  if (plan.blockers.length) return 3;
  const changes = plan.toCreate.length + plan.toGroup.length + (facts.tenantGroupExists ? 0 : 1);
  if (args.mode === 'dry-run') return changes + plan.toDisable.length + (pool.migrating ? 1 : 0) ? 2 : 0;

  state.userPoolId = tenantPoolId;
  if (args.mode === 'apply') {
    if (!facts.tenantGroupExists) {
      await clients.cognito.send(new CreateGroupCommand({ UserPoolId: tenantPoolId, GroupName: args.tenantId }));
      state.createdGroup = true;
      writeState(file, state);
    }
    for (const entry of state.created.filter((c) => !c.passwordSet)) {
      await clients.cognito.send(new AdminSetUserPasswordCommand({ UserPoolId: tenantPoolId, Username: entry.username, Password: unknownPassword(), Permanent: true }));
      entry.passwordSet = true;
      writeState(file, state);
    }
    for (const username of plan.toCreate) {
      const attrs = migratedAttributes(facts.shared.get(username)!);
      await clients.cognito.send(
        new AdminCreateUserCommand({
          UserPoolId: tenantPoolId,
          Username: username,
          MessageAction: 'SUPPRESS',
          UserAttributes: Object.entries(attrs).map(([Name, Value]) => ({ Name, Value })),
        }),
      );
      const entry: State['created'][number] = { username, at: new Date().toISOString(), passwordSet: false };
      state.created.push(entry);
      writeState(file, state);
      await clients.cognito.send(new AdminSetUserPasswordCommand({ UserPoolId: tenantPoolId, Username: username, Password: unknownPassword(), Permanent: true }));
      entry.passwordSet = true;
      writeState(file, state);
    }
    for (const username of plan.toGroup) {
      await clients.cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: tenantPoolId, Username: username, GroupName: args.tenantId }));
      if (!state.grouped.includes(username)) state.grouped.push(username);
      writeState(file, state);
    }
  } else {
    for (const username of plan.toDisable) {
      await clients.cognito.send(new AdminDisableUserCommand({ UserPoolId: sharedId, Username: username }));
      state.disabled.push(username);
      writeState(file, state);
    }
    if (pool.migrating) await publishTenantPool(clients.ssm, args.tenantId, { userPoolId: pool.userPoolId, appClientId: pool.appClientId });
  }
  writeState(file, state);
  out(`done; state in ${file}`);
  return 0;
}

if (require.main === module) {
  (async () => {
    const args = parseArgs(process.argv.slice(2));
    const code = await run(
      args,
      {
        cognito: new CognitoIdentityProviderClient({ region: args.region }),
        ssm: new SSMClient({ region: args.region }),
        cfn: new CloudFormationClient({ region: args.region }),
      },
      (line) => console.log(line),
    );
    process.exit(code);
  })().catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
