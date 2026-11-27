/// <reference types="node" />
/**
 * #1544 (W1C-1.10) — put back to `pending` the USER rows that an Enable
 * flipped to `active` although the user never signed in.
 *
 * Before #1544, disabling and enabling an invited account stored `active`.
 * The account then read as active with no sign-in, so Resend was refused
 * (`ACCOUNT_ALREADY_ACTIVE`) and, once the invitation lapsed, the person
 * could not be invited again. A row is repaired only when it is `active`,
 * has no `lastLoginAt`, and Cognito still holds the user enabled in
 * `FORCE_CHANGE_PASSWORD` (the temporary password was never changed).
 * Cognito is only read.
 *
 * Usage (DRY RUN by default — makes no writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-reenabled-invite-repair.ts \
 *     --tenant <tenantId> --region <region> [--table edforge-identity-basic] [--user-pool <poolId>] \
 *     [--apply --confirm <tenant name> [--production]]
 *
 * Guards:
 *   - the tenant must have an identity METADATA row with a `tenantTag`;
 *   - the user pool comes from METADATA `cognitoUserPoolId` unless given;
 *   - `--apply` needs `--confirm` with the tenant name exactly as in METADATA;
 *   - a `production`-tagged tenant also needs `--production`.
 *
 * Each row is updated only while it is still `active` with no sign-in, so a
 * re-run, or a sign-in meanwhile, is left alone. Output is counts only.
 * Exit 0 nothing left to do, 2 rows to fix (dry run), 1 error.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { AdminGetUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

export const REPAIR_ACTOR = 'system:reenabled-invite-repair';

export interface UserRow {
  tenantId: string;
  entityKey: string;
  status?: string;
  lastLoginAt?: string;
  cognitoUsername?: string;
}

/** What Cognito says about a user; `missing` when the pool has no such user. */
export interface CognitoUser {
  enabled?: boolean;
  userStatus?: string;
  missing?: boolean;
}

export interface Plan {
  users: number;
  activeWithoutSignIn: number;
  toRestore: UserRow[];
}

/** Active rows with no sign-in are the candidates; Cognito decides which are still unused invitations. */
export function candidates(users: UserRow[]): UserRow[] {
  return users.filter((u) => u.status === 'active' && !u.lastLoginAt && !!u.cognitoUsername);
}

export function isUnusedInvitation(cognito: CognitoUser): boolean {
  return !cognito.missing && cognito.enabled !== false && cognito.userStatus === 'FORCE_CHANGE_PASSWORD';
}

export async function planRepair(
  users: UserRow[],
  readCognito: (username: string) => Promise<CognitoUser>,
): Promise<Plan> {
  const active = candidates(users);
  const toRestore: UserRow[] = [];
  for (const user of active) {
    if (isUnusedInvitation(await readCognito(user.cognitoUsername!))) toRestore.push(user);
  }
  return { users: users.length, activeWithoutSignIn: active.length, toRestore };
}

export function restoreCommand(table: string, user: UserRow, now: string): UpdateCommand {
  return new UpdateCommand({
    TableName: table,
    Key: { tenantId: user.tenantId, entityKey: user.entityKey },
    UpdateExpression: 'SET #status = :pending, updatedAt = :now, updatedBy = :by',
    ConditionExpression: '#status = :active AND attribute_not_exists(lastLoginAt)',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: { ':pending': 'pending', ':active': 'active', ':now': now, ':by': REPAIR_ACTOR },
  });
}

export interface Args {
  table: string;
  region: string;
  tenant: string;
  userPool?: string;
  apply: boolean;
  confirm?: string;
  production: boolean;
}

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const region = get('--region');
  const tenant = get('--tenant');
  if (!region) throw new Error('Missing required arg: --region');
  if (!tenant) throw new Error('Missing required arg: --tenant (one tenant per run)');
  const apply = argv.includes('--apply');
  const confirm = get('--confirm');
  if (apply && !confirm) throw new Error('--apply needs --confirm <tenant name>');
  return {
    table: get('--table') ?? 'edforge-identity-basic', region, tenant, userPool: get('--user-pool'),
    apply, confirm, production: argv.includes('--production'),
  };
}

export interface TenantMetadata {
  name?: string;
  tenantTag?: string;
  cognitoUserPoolId?: string;
}

/** Returns the user pool to read; refuses a tenant the guards do not allow. */
export function assertTenant(metadata: TenantMetadata | undefined, args: Pick<Args, 'apply' | 'confirm' | 'production' | 'userPool'>): string {
  if (!metadata) throw new Error('Refusing: the tenant has no identity METADATA row');
  if (!metadata.tenantTag) throw new Error('Refusing: the tenant has no tenantTag');
  const pool = args.userPool ?? metadata.cognitoUserPoolId;
  if (!pool) throw new Error('Refusing: no user pool (METADATA has no cognitoUserPoolId; pass --user-pool)');
  if (args.apply) {
    if (args.confirm !== metadata.name) throw new Error('Refusing --apply: --confirm must be the tenant name exactly');
    if (metadata.tenantTag === 'production' && !args.production) throw new Error('Refusing --apply: a production tenant also needs --production');
  }
  return pool;
}

export async function loadUsers(doc: Pick<DynamoDBDocumentClient, 'send'>, table: string, tenantId: string): Promise<UserRow[]> {
  const out: UserRow[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :p)',
      FilterExpression: 'entityType = :t',
      ExpressionAttributeValues: { ':tenant': tenantId, ':p': 'USER#', ':t': 'USER' },
      ExclusiveStartKey: startKey,
    }));
    out.push(...((page.Items ?? []) as UserRow[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

export function cognitoReader(cognito: Pick<CognitoIdentityProviderClient, 'send'>, userPoolId: string) {
  return async (username: string): Promise<CognitoUser> => {
    try {
      const out = await cognito.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: username }));
      return { enabled: out.Enabled !== false, userStatus: out.UserStatus };
    } catch (e: unknown) {
      if ((e as { name?: string }).name === 'UserNotFoundException') return { missing: true };
      throw e;
    }
  };
}

/** Updates each row; one that changed meanwhile is counted, anything else is rethrown. */
export async function applyPlan(doc: Pick<DynamoDBDocumentClient, 'send'>, table: string, users: UserRow[], now: string): Promise<{ restored: number; changedMeanwhile: number }> {
  let restored = 0;
  let changedMeanwhile = 0;
  for (const user of users) {
    try {
      await doc.send(restoreCommand(table, user, now));
      restored++;
    } catch (e: unknown) {
      if ((e as { name?: string }).name === 'ConditionalCheckFailedException') changedMeanwhile++;
      else throw e;
    }
  }
  return { restored, changedMeanwhile };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const meta = await doc.send(new GetCommand({ TableName: args.table, Key: { tenantId: args.tenant, entityKey: 'METADATA' } }));
  const pool = assertTenant(meta.Item as TenantMetadata | undefined, args);
  process.stderr.write(`[reenabled-invite-repair] tag=${meta.Item?.tenantTag} mode=${args.apply ? 'apply' : 'dry-run'}\n`);
  const read = cognitoReader(new CognitoIdentityProviderClient({ region: args.region }), pool);
  const plan = await planRepair(await loadUsers(doc, args.table, args.tenant), read);
  const result = args.apply ? await applyPlan(doc, args.table, plan.toRestore, new Date().toISOString()) : { restored: 0, changedMeanwhile: 0 };
  console.log(`users=${plan.users} active-without-sign-in=${plan.activeWithoutSignIn} unused-invitations=${plan.toRestore.length} restored=${result.restored} changed-meanwhile=${result.changedMeanwhile}`);
  if (!args.apply && plan.toRestore.length) process.stderr.write('[reenabled-invite-repair] dry run — add --apply --confirm <tenant name> to write\n');
  process.exit(plan.toRestore.length === 0 || args.apply ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[reenabled-invite-repair] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
