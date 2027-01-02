/**
 * Retires a person's second login once their staff record is on the login they
 * keep: the sign-in account and its own rows are deleted, and one USER_ALIAS
 * row keeps past activity under the same person's name. Operator tool; a
 * preview unless --apply carries the code the preview printed.
 *
 *   npx tsx scripts/tenant/retire-login.ts --tenant <id> --old <userId> --keep <userId> --backup-dir <dir> \
 *     [--accept <ENTITY_TYPE>.<field>]... [--apply <code>]
 *   npx tsx scripts/tenant/retire-login.ts --restore <backup.json>
 *
 * Refused unless the old login is disabled, on no staff record, gives no parent
 * or student access, the kept login is active and the people audit shows the
 * staff record was switched from the one to the other. Any other row that still
 * holds the old id, in a field that is not a "who did this" stamp, stops the
 * apply until the work is handed over or named with --accept.
 *
 * The backup holds personal data: keep it off shared drives and out of git.
 * --restore puts the rows back; a deleted sign-in account cannot come back
 * with the same id.
 */
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import {
  AdminDeleteUserCommand,
  AdminDisableUserCommand,
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  DeleteItemCommand,
  DynamoDBClient,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

export const TABLES = {
  identity: 'edforge-identity-basic',
  academics: 'edforge-academics-basic',
  finance: 'edforge-finance-basic',
};
export const ANALYTICS_TABLES = ['edforge-analytics', 'edforge-analytics-landing', 'edforge-user-session-events'];

export type Row = Record<string, unknown> & { tenantId: string; entityKey: string; entityType?: string };

export interface Args {
  tenantId: string;
  oldId: string;
  keepId: string;
  backupDir: string;
  accept: string[];
  apply?: string;
  restore?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArgs(argv: string[]): Args {
  const args: Args = { tenantId: '', oldId: '', keepId: '', backupDir: '', accept: [] };
  const flags: Record<string, (v: string) => void> = {
    '--tenant': (v) => (args.tenantId = v),
    '--old': (v) => (args.oldId = v),
    '--keep': (v) => (args.keepId = v),
    '--backup-dir': (v) => (args.backupDir = v),
    '--accept': (v) => args.accept.push(v),
    '--apply': (v) => (args.apply = v),
    '--restore': (v) => (args.restore = v),
  };
  for (let i = 0; i < argv.length; i += 2) {
    const set = flags[argv[i]];
    if (!set || argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`unknown or incomplete argument: ${argv[i]}`);
    set(argv[i + 1]);
  }
  if (args.restore) return args;
  if (![args.tenantId, args.oldId, args.keepId].every((id) => UUID.test(id))) throw new Error('--tenant, --old and --keep must be ids');
  if (args.oldId === args.keepId) throw new Error('--old and --keep are the same login');
  if (!args.backupDir) throw new Error('--backup-dir is required');
  return args;
}

/** Fields that only say who did something; they stay, and the alias names them. */
const STAMPS = new Set(
  [
    'createdBy', 'updatedBy', 'deletedBy', 'changedBy', 'recordedBy', 'verifiedBy', 'resolvedBy', 'enteredBy', 'gradedBy',
    'publishedBy', 'archivedBy', 'addedBy', 'closedBy', 'decidedBy', 'approvedBy', 'submittedBy', 'checkedBy', 'lockedBy',
    'returnedBy', 'releasedBy', 'withdrawnBy', 'acceptedBy', 'linkedBy', 'enrolledBy', 'droppedBy', 'takenBy', 'grantedBy',
    'assignedBy', 'deactivatedBy', 'undoneBy', 'firstLockedBy', 'healthDetailsUpdatedBy', 'clearanceBy',
    'agreementApprovedBy', 'actorUserId', 'byUserId', 'givenByUserId', 'checkedByUserId',
  ],
);
/** While a row is in one of these, its maker is still a party to it: nothing on it is only a stamp. */
const IN_PROGRESS = new Set(['draft', 'entering', 'pending', 'pending_approval', 'submitted', 'checked', 'returned', 'requested', 'open', 'offered']);
/** Parent and student access. Never accepted: retiring such a login would cut a family off. */
const PORTAL_USES = /(^GUARDIAN_LINK\.(userId|key)$|\.(portalUserId|loginUserId)$|\.guardians\[\]\.userId$)/;
/** Rows that are history whatever field holds the id. */
const HISTORY_TYPES = new Set(['PEOPLE_AUDIT', 'AUDIT', 'AUDIT_LOG']);
const DERIVED_KEY = /^(entityKey|gsi\d+(pk|sk))$/;

/** Every field path of a row whose text holds the id; list positions are not told apart. */
export function pathsHolding(value: unknown, id: string, at = ''): string[] {
  if (typeof value === 'string') return value.includes(id) ? [at] : [];
  if (value instanceof Set) return pathsHolding([...value], id, at);
  if (Array.isArray(value)) return [...new Set(value.flatMap((v) => pathsHolding(v, id, `${at}[]`)))];
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => [
      ...(k.includes(id) ? [at ? `${at}.{key}` : '{key}'] : []),
      ...pathsHolding(v, id, at ? `${at}.${k}` : k),
    ]);
  }
  return [];
}

export function isOwnRow(table: string, row: Row, oldId: string): boolean {
  if (table !== TABLES.identity) return false;
  if (row.entityKey === `USER#${oldId}` || row.entityKey.startsWith(`USER#${oldId}#`)) return true;
  if (row.entityKey === `LOGIN_REISSUE#${oldId}`) return true;
  return row.entityType === 'SESSION' && row.userId === oldId;
}

/** `ENTITY_TYPE.field` for each use of the id that is more than a stamp; empty for history. */
export function openUses(row: Row, oldId: string): string[] {
  const type = row.entityType ?? '(none)';
  if (HISTORY_TYPES.has(type)) return [];
  const paths = pathsHolding(row, oldId);
  const named = paths.filter((p) => !DERIVED_KEY.test(p));
  if (paths.length && !named.length) return [`${type}.key`];
  const unfinished = IN_PROGRESS.has(String(row.state ?? row.status ?? '').toLowerCase());
  return named
    .filter((p) => unfinished || !(STAMPS.has(p.split('.').pop()!.replace(/\[\]/g, '')) || p === 'actor.userId'))
    .map((p) => `${type}.${p}`);
}

function namesPortalRole(value: unknown): boolean {
  if (value === 'Parent' || value === 'Student') return true;
  if (value && typeof value === 'object') return Object.values(value).some(namesPortalRole);
  return false;
}

export interface Plan {
  user: Row | undefined;
  keep: Row;
  /** The alias is already written: an earlier apply stopped part way. */
  resuming: boolean;
  own: Row[];
  /** Aliases from the old login's own earlier ids; they are repointed at the kept login. */
  earlierAliases: Row[];
  history: Record<string, number>;
  open: Record<string, number>;
  refusals: string[];
  code: string;
}

export function buildPlan(rows: Record<string, Row[]>, args: Pick<Args, 'oldId' | 'keepId' | 'accept'>): Plan {
  const identity = rows[TABLES.identity] ?? [];
  const find = (key: string) => identity.find((r) => r.entityKey === key);
  const user = find(`USER#${args.oldId}`);
  const keep = find(`USER#${args.keepId}`);
  const alias = find(`USER_ALIAS#${args.oldId}`);
  const resuming = !user && alias?.userId === args.keepId;
  const refusals: string[] = [];
  if (!keep || keep.status !== 'active') refusals.push('the login to keep is missing or not active');
  if (!user && !resuming) refusals.push('no such login');
  if (user) {
    // A disabled account is stored as `inactive`.
    if (user.status !== 'inactive') refusals.push('the old login is not disabled');
    if (user.staffId || identity.some((r) => r.entityType === 'STAFF' && r.userId === args.oldId)) {
      refusals.push('the old login is still on a staff record: switch it first');
    }
    const roles = identity.filter((r) => r.entityKey.startsWith(`USER#${args.oldId}#ROLE#`));
    const linked = Object.values(rows).flat().some((r) => openUses(r, args.oldId).some((use) => PORTAL_USES.test(use)));
    if (user.studentLoginFor || linked || roles.some((r) => namesPortalRole(r))) {
      refusals.push('the old login gives parent or student access');
    }
    const switched = identity.some((r) =>
      r.action === 'STAFF_LOGIN_SWITCHED' &&
      (r.before as { userId?: string } | undefined)?.userId === args.oldId &&
      (r.after as { userId?: string } | undefined)?.userId === args.keepId);
    if (!switched) refusals.push('no staff record was switched from the old login to the one kept');
  }

  const own: Row[] = [];
  const earlierIds = (user?.previousUserIds as string[] | undefined) ?? [];
  const earlierAliases = identity.filter((r) => earlierIds.some((id) => r.entityKey === `USER_ALIAS#${id}`));
  const accepted: string[] = [];
  const history: Record<string, number> = {};
  const open: Record<string, number> = {};
  const count = (bucket: Record<string, number>, key: string) => (bucket[key] = (bucket[key] ?? 0) + 1);
  for (const [table, list] of Object.entries(rows)) {
    for (const row of list) {
      if (isOwnRow(table, row, args.oldId)) {
        own.push(row);
        continue;
      }
      if (row.entityKey === `USER_ALIAS#${args.oldId}` || earlierAliases.includes(row) || !pathsHolding(row, args.oldId).length) continue;
      // The kept login's list of earlier ids is this tool's own write.
      const read = row.entityKey === `USER#${args.keepId}` ? { ...row, previousUserIds: undefined } : row;
      if (!pathsHolding(read, args.oldId).length) continue;
      const uses = openUses(read, args.oldId);
      if (!uses.length) count(history, `${table} ${row.entityType ?? '(none)'}`);
      for (const use of uses) {
        if (args.accept.includes(use) && !PORTAL_USES.test(use)) accepted.push(`${use} ${row.entityKey}`);
        else count(open, use);
      }
    }
  }
  const code = createHash('sha256')
    .update([args.oldId, args.keepId, user?.cognitoUsername, ...own.map((r) => r.entityKey).sort(), ...accepted.sort()].join('\n'))
    .digest('hex')
    .slice(0, 12);
  return { user, keep: keep as Row, resuming, own, earlierAliases, history, open, refusals, code };
}

export interface Deps {
  db: DynamoDBClient;
  cognito: CognitoIdentityProviderClient;
  userPoolId: string;
  log: (line: string) => void;
}

const item = (row: Record<string, unknown>) => marshall(row, { removeUndefinedValues: true }) as Record<string, AttributeValue>;

async function tenantRows(db: DynamoDBClient, table: string, tenantId: string): Promise<Row[]> {
  const rows: Row[] = [];
  let startKey: Record<string, AttributeValue> | undefined;
  do {
    const page = await db.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'tenantId = :t',
      ExpressionAttributeValues: { ':t': { S: tenantId } },
      ExclusiveStartKey: startKey,
      ConsistentRead: true,
    }));
    rows.push(...(page.Items ?? []).map((i) => unmarshall(i) as Row));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

/** Analytics rows are derived history and are only counted. */
async function analyticsCounts(db: DynamoDBClient, oldId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of ANALYTICS_TABLES) {
    let startKey: Record<string, AttributeValue> | undefined;
    let found = 0;
    try {
      do {
        const page = await db.send(new ScanCommand({ TableName: table, ExclusiveStartKey: startKey }));
        found += (page.Items ?? []).filter((i) => JSON.stringify(i).includes(oldId)).length;
        startKey = page.LastEvaluatedKey;
      } while (startKey);
      out[table] = found;
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'ResourceNotFoundException') throw err;
    }
  }
  return out;
}

/** The sign-in account, only when it is this login's own: the pool is shared by every tenant. */
async function signIn(deps: Deps, username: string, oldId: string, tenantId: string) {
  try {
    const account = await deps.cognito.send(new AdminGetUserCommand({ UserPoolId: deps.userPoolId, Username: username }));
    const attr = (name: string) => account.UserAttributes?.find((a) => a.Name === name)?.Value;
    if (attr('sub') !== oldId || attr('custom:tenantId') !== tenantId) {
      throw new Error('the sign-in account under that name is not this login; nothing was changed');
    }
    return account;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'UserNotFoundException') return undefined;
    throw err;
  }
}

interface Backup {
  tenantId: string;
  oldId: string;
  keepId: string;
  takenAt: string;
  rows: Row[];
  keepBefore: Row;
  signIn?: unknown;
}

export async function run(args: Args, deps: Deps, now = new Date()): Promise<Plan> {
  const rows: Record<string, Row[]> = {};
  for (const table of Object.values(TABLES)) rows[table] = await tenantRows(deps.db, table, args.tenantId);
  const plan = buildPlan(rows, args);
  const name = (u?: Row) => (u ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() : '(gone)');
  deps.log(`keep ${args.keepId} ${name(plan.keep)} ${plan.keep?.email ?? ''}`);
  deps.log(`retire ${args.oldId} ${name(plan.user)} ${plan.user?.email ?? ''}`);
  deps.log(`delete ${plan.own.length} rows:\n${plan.own.map((r) => `  ${r.entityKey}`).join('\n')}`);
  deps.log(`stays as history: ${JSON.stringify(plan.history)}`);
  deps.log(`analytics rows that hold the old id (left as they are): ${JSON.stringify(await analyticsCounts(deps.db, args.oldId))}`);
  deps.log(`still in use (hand over, or --accept each): ${JSON.stringify(plan.open)}`);
  if (plan.refusals.length) deps.log(`refused: ${plan.refusals.join('; ')}`);

  if (!args.apply) {
    deps.log(`preview only. To do it: --apply ${plan.code}`);
    return plan;
  }
  if (plan.refusals.length) throw new Error(`refused: ${plan.refusals.join('; ')}`);
  if (Object.keys(plan.open).length) throw new Error('refused: the old id is still in use');
  if (!plan.resuming && args.apply !== plan.code) throw new Error('the records changed since that preview; read a new one');

  const username = (plan.user?.cognitoUsername ?? plan.own.find((r) => r.cognitoUsername)?.cognitoUsername) as string | undefined;
  const aliasUsername = rows[TABLES.identity].find((r) => r.entityKey === `USER_ALIAS#${args.oldId}`)?.cognitoUsername as string | undefined;
  const loginName = username ?? aliasUsername;
  const account = loginName ? await signIn(deps, loginName, args.oldId, args.tenantId) : undefined;

  // A resumed run has nothing left worth saving: the first run's backup holds every row.
  if (plan.user) {
    fs.mkdirSync(args.backupDir, { recursive: true, mode: 0o700 });
    const file = path.join(args.backupDir, `retire-${args.oldId}-${now.toISOString().replace(/[:.]/g, '-')}.json`);
    const backup: Backup = {
      tenantId: args.tenantId, oldId: args.oldId, keepId: args.keepId, takenAt: now.toISOString(),
      rows: [...plan.own, ...plan.earlierAliases], keepBefore: plan.keep,
      signIn: account && { username: loginName, attributes: account.UserAttributes, status: account.UserStatus },
    };
    fs.writeFileSync(file, JSON.stringify(backup, null, 2), { mode: 0o600, flag: 'wx' });
    deps.log(`backup written to ${file}`);
  }

  const userKey = `USER#${args.oldId}`;
  if (plan.user) {
    const at = now.toISOString();
    const auditId = randomUUID();
    const formerIds = (plan.user.previousUserIds as string[] | undefined) ?? [];
    const keepFormer = (plan.keep.previousUserIds as string[] | undefined) ?? [];
    const alias = (formerId: string) => ({
      Put: {
        TableName: TABLES.identity,
        Item: item({
          tenantId: args.tenantId, entityKey: `USER_ALIAS#${formerId}`, entityType: 'USER_ALIAS',
          aliasOf: formerId, userId: args.keepId, cognitoUsername: formerId === args.oldId ? loginName : undefined, updatedAt: at,
        }),
      },
    });
    const version = plan.user.version as number | undefined;
    await deps.db.send(new TransactWriteItemsCommand({
      TransactItems: [
        {
          Delete: {
            TableName: TABLES.identity,
            Key: item({ tenantId: args.tenantId, entityKey: userKey }),
            ConditionExpression: `#status = :inactive AND attribute_not_exists(staffId)${version === undefined ? '' : ' AND #version = :version'}`,
            ExpressionAttributeNames: { '#status': 'status', ...(version !== undefined && { '#version': 'version' }) },
            ExpressionAttributeValues: item({ ':inactive': 'inactive', ...(version !== undefined && { ':version': version }) }),
          },
        },
        ...[...formerIds, args.oldId].map(alias),
        {
          Update: {
            TableName: TABLES.identity,
            Key: item({ tenantId: args.tenantId, entityKey: `USER#${args.keepId}` }),
            // Earlier ids go first: the last one names the kept login's own email change.
            UpdateExpression: 'SET previousUserIds = :ids, updatedAt = :at',
            ConditionExpression: '#status = :active',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: item({ ':ids': [...new Set([...formerIds, args.oldId, ...keepFormer])], ':at': at, ':active': 'active' }),
          },
        },
        {
          Put: {
            TableName: TABLES.identity,
            Item: item({
              tenantId: args.tenantId, entityKey: `AUDIT#PEOPLE#${at}#${auditId}`, entityType: 'PEOPLE_AUDIT',
              auditId, occurredAt: at, createdAt: at, action: 'USER_PURGED',
              actor: { userId: 'operator', kind: 'system' },
              target: { type: 'USER', id: args.oldId },
              subject: { userId: args.keepId },
              before: { userId: args.oldId, status: 'inactive' },
              reason: 'Second login retired into the login the person keeps',
            }),
          },
        },
      ],
    }));
  }
  for (const row of plan.own.filter((r) => r.entityKey !== userKey)) {
    await deps.db.send(new DeleteItemCommand({ TableName: TABLES.identity, Key: item({ tenantId: args.tenantId, entityKey: row.entityKey }) }));
  }
  if (account && loginName) {
    const target = { UserPoolId: deps.userPoolId, Username: loginName };
    await deps.cognito.send(new AdminDisableUserCommand(target));
    await deps.cognito.send(new AdminDeleteUserCommand(target));
  }
  // The email was on the alias only so a stopped run could finish the sign-in account.
  await deps.db.send(new UpdateItemCommand({
    TableName: TABLES.identity,
    Key: item({ tenantId: args.tenantId, entityKey: `USER_ALIAS#${args.oldId}` }),
    UpdateExpression: 'REMOVE cognitoUsername',
  }));
  deps.log(`done: ${args.oldId} is retired`);
  return plan;
}

export async function restore(file: string, db: DynamoDBClient, log: (line: string) => void): Promise<void> {
  const backup = JSON.parse(fs.readFileSync(file, 'utf8')) as Backup;
  if (!backup.rows.some((r) => r.entityKey === `USER#${backup.oldId}`)) throw new Error('that file holds no login to restore; nothing was changed');
  // Old sessions stay ended. An earlier id's alias is put back over the repointed one.
  for (const row of backup.rows.filter((r) => r.entityType !== 'SESSION')) {
    try {
      await db.send(new PutItemCommand({
        TableName: TABLES.identity,
        Item: item(row),
        ...(row.entityType !== 'USER_ALIAS' && { ConditionExpression: 'attribute_not_exists(entityKey)' }),
      }));
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      log(`left as it is, already there: ${row.entityKey}`);
    }
  }
  await db.send(new DeleteItemCommand({ TableName: TABLES.identity, Key: item({ tenantId: backup.tenantId, entityKey: `USER_ALIAS#${backup.oldId}` }) }));
  const before = backup.keepBefore.previousUserIds as string[] | undefined;
  await db.send(new UpdateItemCommand({
    TableName: TABLES.identity,
    Key: item({ tenantId: backup.tenantId, entityKey: `USER#${backup.keepId}` }),
    UpdateExpression: before ? 'SET previousUserIds = :ids' : 'REMOVE previousUserIds',
    ...(before && { ExpressionAttributeValues: item({ ':ids': before }) }),
  }));
  log('restored. Sessions and the sign-in account were not recreated.');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const region = process.env.AWS_REGION ?? 'ap-south-1';
  const db = new DynamoDBClient({ region });
  if (args.restore) return restore(args.restore, db, console.log);
  const stack = await new CloudFormationClient({ region }).send(new DescribeStacksCommand({ StackName: 'tenant-template-stack-basic' }));
  const userPoolId = stack.Stacks?.[0]?.Outputs?.find((o) => o.OutputKey === 'TenantUserpoolId')?.OutputValue;
  if (!userPoolId) throw new Error('tenant-template-stack-basic has no TenantUserpoolId output');
  await run(args, { db, cognito: new CognitoIdentityProviderClient({ region }), userPoolId, log: console.log });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
