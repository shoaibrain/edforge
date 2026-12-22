/// <reference types="node" />
/**
 * Pilot migration of one tenant into a user pool of its own (#1785).
 *
 * The move is lazy: the tenant's pool is created with the user-migration
 * trigger (`edforge-tenant-user-migration`, controlplane-stack), and each user
 * moves the first time they sign in or reset their password. Shared-pool users
 * are never changed or deleted, so rollback is withdrawing the pool from the
 * registry.
 *
 * NEVER run against a pilot tenant without the owner's explicit yes for that
 * tenant and window. Rehearse on Floci or the internal test tenant.
 *
 * Steps, each recorded in a state file so a re-run resumes where it stopped:
 *   (default)   dry run: checks the preconditions and prints the plan; changes nothing.
 *   --apply     creates the tenant's pool and app client with the migration
 *               trigger (not yet trusted by anything).
 *   --publish   puts the pool under /edforge/tenant-idp: from then on the
 *               authorizer and the services accept its tokens and identity
 *               manages the tenant's users there. Do this only with the sign-in
 *               cutover (the frontend pointing the tenant at the new pool).
 *   --rollback  withdraws the pool from /edforge/tenant-idp: the shared pool is
 *               the tenant's pool again. The new pool is kept (delete it by hand
 *               once nothing needs it). Passwords changed in the new pool after
 *               a user moved are not carried back.
 *
 * Preconditions checked in every mode: every shared-pool user of the tenant has
 * `custom:edforgeUserId` (run identity-backfill-stable-user-id.ts first), and
 * the migration trigger exists in this account and Region.
 *
 * Usage:
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-migrate-tenant-pool.ts \
 *     --tenant <tenantId> --region <region> [--apply | --publish | --rollback] [--confirm-tenant <tenantId>]
 *
 * --apply, --publish and --rollback need --confirm-tenant repeating the tenant
 * id. The state file goes to ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}
 * (mode 0600), never into the repository. Exit 0 done or nothing to do, 2 dry
 * run with steps planned, 3 a precondition failed, 1 error.
 */

import * as fs from 'fs';
import * as path from 'path';
import { CognitoIdentityProviderClient, DescribeUserPoolCommand, ListUsersInGroupCommand } from '@aws-sdk/client-cognito-identity-provider';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { LambdaClient, GetFunctionCommand } from '@aws-sdk/client-lambda';
import { DeleteParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import {
  ensureTenantPool,
  publishTenantPool,
  tenantPoolOf,
  tenantPoolParameterName,
  type Sender,
} from '../../server/lib/bootstrap-template/lambda/tenant-lifecycle/tenant-pool';

export const MIGRATION_FUNCTION_NAME = 'edforge-tenant-user-migration';
const STABLE_ID = 'custom:edforgeUserId';

export type Mode = 'dry-run' | 'apply' | 'publish' | 'rollback';

export interface Args {
  tenantId: string;
  region: string;
  mode: Mode;
  tenantStack: string;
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
  const tenantId = get('--tenant');
  const region = get('--region');
  if (!tenantId || !region) throw new Error('Pass --tenant and --region');
  const modes = (['apply', 'publish', 'rollback'] as const).filter((m) => argv.includes(`--${m}`));
  if (modes.length > 1) throw new Error('Pass at most one of --apply, --publish, --rollback');
  const mode: Mode = modes[0] ?? 'dry-run';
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
  created?: { at: string; userPoolId: string; appClientId: string };
  published?: { at: string };
  rolledBack?: { at: string };
}

export function statePath(logDir: string, tenantId: string): string {
  return path.join(logDir, `identity-migrate-tenant-pool-${tenantId}.json`);
}

export function readState(file: string, tenantId: string): State {
  if (!fs.existsSync(file)) return { tenantId };
  const state = JSON.parse(fs.readFileSync(file, 'utf8')) as State;
  if (state.tenantId !== tenantId) throw new Error(`${file} belongs to another tenant`);
  return state;
}

export function writeState(file: string, state: State): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

export interface Facts {
  usersInSharedPool: number;
  usersWithoutStableId: number;
  triggerArn?: string;
  ownPool?: { userPoolId: string; appClientId: string; published: boolean; hasTrigger: boolean };
}

export interface Plan {
  blockers: string[];
  steps: string[];
}

/** What the mode would do, given what exists. Pure. */
export function planMigration(mode: Mode, facts: Facts, state: State): Plan {
  const blockers: string[] = [];
  const steps: string[] = [];
  if (facts.usersWithoutStableId > 0) blockers.push(`${facts.usersWithoutStableId} user(s) have no ${STABLE_ID}: run identity-backfill-stable-user-id.ts first`);
  if (!facts.triggerArn) blockers.push(`${MIGRATION_FUNCTION_NAME} is not deployed (controlplane-stack)`);
  if (facts.ownPool && !facts.ownPool.hasTrigger && !state.created) blockers.push('the tenant already has its own pool without the migration trigger; it was not made by this script');

  const target = mode === 'dry-run' ? (facts.ownPool?.published ? 'rollback' : facts.ownPool ? 'publish' : 'apply') : mode;
  if (target === 'apply' && !facts.ownPool) steps.push('create the tenant pool and app client with the migration trigger');
  if (target === 'publish' && !facts.ownPool) blockers.push('no tenant pool yet: run --apply first');
  if (target === 'publish' && facts.ownPool && !facts.ownPool.published) steps.push('publish the pool at its tenant-idp parameter (cutover)');
  if (target === 'rollback' && facts.ownPool?.published) steps.push('withdraw the pool from its tenant-idp parameter');
  return { blockers: mode === 'rollback' ? [] : blockers, steps };
}

async function gatherFacts(args: Args, cognito: Sender, ssm: Sender, lambda: Sender, sharedPoolId: string): Promise<Facts> {
  let usersInSharedPool = 0;
  let usersWithoutStableId = 0;
  let token: string | undefined;
  do {
    const page = await cognito.send(new ListUsersInGroupCommand({ UserPoolId: sharedPoolId, GroupName: args.tenantId, NextToken: token }));
    for (const u of page.Users ?? []) {
      usersInSharedPool++;
      if (!(u.Attributes ?? []).some((a: { Name: string; Value?: string }) => a.Name === STABLE_ID && a.Value)) usersWithoutStableId++;
    }
    token = page.NextToken;
  } while (token);

  let triggerArn: string | undefined;
  try {
    triggerArn = (await lambda.send(new GetFunctionCommand({ FunctionName: MIGRATION_FUNCTION_NAME }))).Configuration?.FunctionArn;
  } catch (err) {
    if ((err as { name?: string }).name !== 'ResourceNotFoundException') throw err;
  }

  const published = await tenantPoolOf(ssm, args.tenantId);
  const state = readState(statePath(args.logDir, args.tenantId), args.tenantId);
  const known = published ?? state.created;
  let ownPool: Facts['ownPool'];
  if (known) {
    const pool = (await cognito.send(new DescribeUserPoolCommand({ UserPoolId: known.userPoolId }))).UserPool;
    ownPool = { userPoolId: known.userPoolId, appClientId: known.appClientId, published: Boolean(published), hasTrigger: Boolean(pool?.LambdaConfig?.UserMigration) };
  }
  return { usersInSharedPool, usersWithoutStableId, triggerArn, ownPool };
}

async function sharedPool(cfn: Sender, stack: string): Promise<{ userPoolId: string; appClientId: string }> {
  const res = await cfn.send(new DescribeStacksCommand({ StackName: stack }));
  const outputs = Object.fromEntries((res.Stacks?.[0]?.Outputs ?? []).map((o: { OutputKey: string; OutputValue: string }) => [o.OutputKey, o.OutputValue]));
  if (!outputs.TenantUserpoolId || !outputs.UserPoolClientId) throw new Error(`${stack} has no TenantUserpoolId/UserPoolClientId output`);
  return { userPoolId: outputs.TenantUserpoolId, appClientId: outputs.UserPoolClientId };
}

export async function run(args: Args, clients: { cognito: Sender; ssm: Sender; lambda: Sender; cfn: Sender }, out: (line: string) => void): Promise<number> {
  const file = statePath(args.logDir, args.tenantId);
  const state = readState(file, args.tenantId);
  const shared = await sharedPool(clients.cfn, args.tenantStack);
  const facts = await gatherFacts(args, clients.cognito, clients.ssm, clients.lambda, shared.userPoolId);
  const plan = planMigration(args.mode, facts, state);
  out(`tenant users in the shared pool: ${facts.usersInSharedPool}; without a stable id: ${facts.usersWithoutStableId}`);
  out(`own pool: ${facts.ownPool ? `${facts.ownPool.published ? 'published' : 'not published'}, trigger ${facts.ownPool.hasTrigger ? 'attached' : 'missing'}` : 'none'}`);
  for (const b of plan.blockers) out(`BLOCKED: ${b}`);
  for (const s of plan.steps) out(`${args.mode === 'dry-run' ? 'would' : 'will'}: ${s}`);
  if (plan.blockers.length) return 3;
  if (args.mode === 'dry-run') return plan.steps.length ? 2 : 0;
  if (!plan.steps.length) {
    out('nothing to do');
    return 0;
  }

  if (args.mode === 'apply') {
    const pool = await ensureTenantPool(clients.cognito, clients.ssm, args.tenantId, shared, { userMigrationLambdaArn: facts.triggerArn, publish: false });
    state.created = { at: new Date().toISOString(), userPoolId: pool.userPoolId, appClientId: pool.appClientId };
    delete state.rolledBack;
    writeState(file, state);
  } else if (args.mode === 'publish') {
    await publishTenantPool(clients.ssm, args.tenantId, { userPoolId: facts.ownPool!.userPoolId, appClientId: facts.ownPool!.appClientId, migrating: true });
    state.created ??= { at: new Date().toISOString(), userPoolId: facts.ownPool!.userPoolId, appClientId: facts.ownPool!.appClientId };
    state.published = { at: new Date().toISOString() };
    delete state.rolledBack;
    writeState(file, state);
  } else {
    try {
      await clients.ssm.send(new DeleteParameterCommand({ Name: tenantPoolParameterName(args.tenantId) }));
    } catch (err) {
      if ((err as { name?: string }).name !== 'ParameterNotFound') throw err;
    }
    state.rolledBack = { at: new Date().toISOString() };
    delete state.published;
    writeState(file, state);
  }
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
        lambda: new LambdaClient({ region: args.region }),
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
