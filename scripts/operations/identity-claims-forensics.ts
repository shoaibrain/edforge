/// <reference types="node" />
/**
 * Identity claims forensics (FIN-H.2, S-01) — read-only.
 *
 * Checks that what the tenant user pool says about each user agrees with the
 * identity service:
 *
 *   MISSING_TENANT_ATTRIBUTE  the user has no custom:tenantId
 *   NOT_IN_TENANT_GROUP       the user is not in the group named by its custom:tenantId
 *   IN_OTHER_TENANT_GROUP     the user is in another tenant's group
 *   NO_IDENTITY_USER          no identity USER row matches the user
 *   IDENTITY_TENANT_MISMATCH  the matching USER row lives under another tenant
 *   ROLE_MISMATCH             custom:userRole differs from the USER row's globalRole
 *   CLIENT_ATTRIBUTE_WRITE    CloudTrail holds a client-side (non-admin) attribute write
 *                             (UpdateUserAttributes or SignUp)
 *
 * Tenant groups are named by tenant id (tenant-lifecycle provisioner). The
 * identity table is Queried one tenant partition at a time, for the tenants
 * the pool itself names; it is never Scanned.
 *
 * CloudTrail is read from a file, so this script needs no CloudTrail client:
 *
 *   aws cloudtrail lookup-events --region <region> --start-time <since> \
 *     --lookup-attributes AttributeKey=EventName,AttributeValue=UpdateUserAttributes \
 *     --output json > trail-update.json
 *   (and the same with AttributeValue=SignUp > trail-signup.json)
 *
 * LookupEvents returns management events only. If these Cognito calls are
 * recorded as data events in this account, also query the trail's S3 or Lake
 * store for them; an empty file alone is not proof of absence.
 *
 * Usage (read-only — makes NO writes to AWS):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-claims-forensics.ts \
 *     --user-pool-id <pool> --region <region> --identity-table edforge-identity-basic \
 *     --since 2026-08-01 --trail-events trail-update.json,trail-signup.json \
 *     [--tenant <tenantId>] [--out <dir>]
 *
 * `--skip-trail` replaces `--trail-events` only when the trail is checked
 * another way; the summary then says so. Stdout carries counts only. Raw rows
 * (usernames, tenant ids) go to a 0600 file under --out, default
 * ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}; never commit it. Exit 0
 * clean, 2 findings, 1 runtime error.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  CognitoIdentityProviderClient,
  ListGroupsCommand,
  ListUsersCommand,
  ListUsersInGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

export type Check =
  | 'MISSING_TENANT_ATTRIBUTE'
  | 'NOT_IN_TENANT_GROUP'
  | 'IN_OTHER_TENANT_GROUP'
  | 'NO_IDENTITY_USER'
  | 'IDENTITY_TENANT_MISMATCH'
  | 'ROLE_MISMATCH'
  | 'CLIENT_ATTRIBUTE_WRITE';

export const CHECKS: Check[] = [
  'MISSING_TENANT_ATTRIBUTE',
  'NOT_IN_TENANT_GROUP',
  'IN_OTHER_TENANT_GROUP',
  'NO_IDENTITY_USER',
  'IDENTITY_TENANT_MISMATCH',
  'ROLE_MISMATCH',
  'CLIENT_ATTRIBUTE_WRITE',
];

export interface PoolUser {
  username: string;
  sub?: string;
  enabled?: boolean;
  status?: string;
  attributes: Record<string, string>;
  groups: string[];
}

export interface IdentityUserRow {
  tenantId: string;
  userId: string;
  cognitoUsername?: string;
  cognitoSub?: string;
  globalRole?: string;
  status?: string;
}

export interface TrailEvent {
  eventName: string;
  eventTime?: string;
  /** The user the call acted on, when CloudTrail names one. */
  username?: string;
  sub?: string;
  userPoolId?: string;
}

export interface Finding {
  check: Check;
  username?: string;
  tenantId?: string;
  detail: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Groups named by a tenant id are tenant groups; any other group is ignored. */
export const isTenantGroup = (name: string): boolean => UUID.test(name);

export function compare(
  users: PoolUser[],
  identityUsers: IdentityUserRow[],
  events: TrailEvent[],
  userPoolId?: string,
): Finding[] {
  const bySub = new Map<string, IdentityUserRow>();
  const byUsername = new Map<string, IdentityUserRow>();
  for (const row of identityUsers) {
    if (row.cognitoSub) bySub.set(row.cognitoSub, row);
    if (row.cognitoUsername) byUsername.set(row.cognitoUsername, row);
  }

  const out: Finding[] = [];
  for (const u of users) {
    const tenantId = u.attributes['custom:tenantId'];
    const role = u.attributes['custom:userRole'];
    const tenantGroups = u.groups.filter(isTenantGroup);

    if (!tenantId) {
      out.push({ check: 'MISSING_TENANT_ATTRIBUTE', username: u.username, detail: 'no custom:tenantId' });
    } else if (!u.groups.includes(tenantId)) {
      out.push({ check: 'NOT_IN_TENANT_GROUP', username: u.username, tenantId, detail: 'not a member of its tenant group' });
    }
    const others = tenantGroups.filter((g) => g !== tenantId);
    if (others.length > 0) {
      out.push({
        check: 'IN_OTHER_TENANT_GROUP',
        username: u.username,
        tenantId,
        detail: `member of ${others.length} other tenant group(s): ${others.join(' ')}`,
      });
    }

    const row = (u.sub && bySub.get(u.sub)) || byUsername.get(u.username);
    if (!row) {
      out.push({ check: 'NO_IDENTITY_USER', username: u.username, tenantId, detail: 'no identity USER row by sub or username' });
      continue;
    }
    if (tenantId && row.tenantId !== tenantId) {
      out.push({
        check: 'IDENTITY_TENANT_MISMATCH',
        username: u.username,
        tenantId,
        detail: `identity row is under tenant ${row.tenantId}`,
      });
    }
    if ((role ?? '') !== (row.globalRole ?? '')) {
      out.push({
        check: 'ROLE_MISMATCH',
        username: u.username,
        tenantId,
        detail: `pool role ${role ?? '(none)'} vs identity globalRole ${row.globalRole ?? '(none)'}`,
      });
    }
  }

  for (const e of events) {
    if (userPoolId && e.userPoolId && e.userPoolId !== userPoolId) continue;
    out.push({
      check: 'CLIENT_ATTRIBUTE_WRITE',
      username: e.username ?? e.sub,
      detail: `${e.eventName} at ${e.eventTime ?? 'unknown time'}`,
    });
  }
  return out;
}

export function summarize(findings: Finding[]): Record<Check, number> {
  const counts = Object.fromEntries(CHECKS.map((c) => [c, 0])) as Record<Check, number>;
  for (const f of findings) counts[f.check]++;
  return counts;
}

/** Narrows the pool to one tenant: its attribute or its group names the tenant. */
export function forTenant(users: PoolUser[], tenant?: string): PoolUser[] {
  if (!tenant) return users;
  return users.filter((u) => u.attributes['custom:tenantId'] === tenant || u.groups.includes(tenant));
}

/** Every tenant id the pool names, by attribute or by group. */
export function tenantsNamed(users: PoolUser[]): string[] {
  const set = new Set<string>();
  for (const u of users) {
    const t = u.attributes['custom:tenantId'];
    if (t) set.add(t);
    for (const g of u.groups) if (isTenantGroup(g)) set.add(g);
  }
  return [...set].sort();
}

/** Reads `aws cloudtrail lookup-events --output json` output. */
export function parseTrailEvents(json: string): TrailEvent[] {
  const doc = JSON.parse(json) as { Events?: Array<Record<string, any>> };
  const out: TrailEvent[] = [];
  for (const e of doc.Events ?? []) {
    const name = e.EventName as string | undefined;
    if (name !== 'UpdateUserAttributes' && name !== 'SignUp') continue;
    let inner: Record<string, any> = {};
    try {
      inner = e.CloudTrailEvent ? JSON.parse(e.CloudTrailEvent) : {};
    } catch {
      inner = {};
    }
    const extra = inner.additionalEventData ?? {};
    out.push({
      eventName: name,
      eventTime: e.EventTime ? String(e.EventTime) : inner.eventTime,
      username: e.Username ?? inner.requestParameters?.username,
      sub: extra.sub,
      userPoolId: extra.userPoolId ?? inner.requestParameters?.userPoolId,
    });
  }
  return out;
}

export interface Args {
  userPoolId: string;
  region: string;
  identityTable: string;
  since: string;
  tenant?: string;
  trailFiles: string[];
  skipTrail: boolean;
  out: string;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const userPoolId = get('--user-pool-id');
  const region = get('--region');
  const identityTable = get('--identity-table');
  const since = get('--since');
  if (!userPoolId) throw new Error('Missing required arg: --user-pool-id');
  if (!region) throw new Error('Missing required arg: --region');
  if (!identityTable) throw new Error('Missing required arg: --identity-table');
  if (!since || Number.isNaN(Date.parse(since))) throw new Error('--since must be a date, e.g. 2026-08-01');
  const trail = get('--trail-events');
  const skipTrail = argv.includes('--skip-trail');
  if (!trail && !skipTrail) throw new Error('Pass --trail-events <file[,file]>, or --skip-trail if the trail is checked another way');
  if (trail && skipTrail) throw new Error('Pass --trail-events or --skip-trail, not both');
  return {
    userPoolId,
    region,
    identityTable,
    since,
    tenant: get('--tenant'),
    trailFiles: trail ? trail.split(',').map((s) => s.trim()).filter(Boolean) : [],
    skipTrail,
    out: get('--out') ?? env.EDFORGE_DEPLOY_LOG_DIR ?? '/tmp/edforge-deploys',
  };
}

/** Events before --since are outside the window being examined. */
export function inWindow(events: TrailEvent[], since: string): TrailEvent[] {
  const from = Date.parse(since);
  return events.filter((e) => !e.eventTime || Number.isNaN(Date.parse(e.eventTime)) || Date.parse(e.eventTime) >= from);
}

async function loadPool(cognito: CognitoIdentityProviderClient, userPoolId: string): Promise<PoolUser[]> {
  const users = new Map<string, PoolUser>();
  let token: string | undefined;
  do {
    const page = await cognito.send(new ListUsersCommand({ UserPoolId: userPoolId, PaginationToken: token }));
    for (const u of page.Users ?? []) {
      const attributes = Object.fromEntries((u.Attributes ?? []).map((a) => [a.Name!, a.Value ?? '']));
      users.set(u.Username!, {
        username: u.Username!,
        sub: attributes.sub,
        enabled: u.Enabled,
        status: u.UserStatus,
        attributes,
        groups: [],
      });
    }
    token = page.PaginationToken;
  } while (token);

  let groupToken: string | undefined;
  do {
    const page = await cognito.send(new ListGroupsCommand({ UserPoolId: userPoolId, NextToken: groupToken }));
    for (const g of page.Groups ?? []) {
      let memberToken: string | undefined;
      do {
        const members = await cognito.send(
          new ListUsersInGroupCommand({ UserPoolId: userPoolId, GroupName: g.GroupName!, NextToken: memberToken }),
        );
        for (const m of members.Users ?? []) users.get(m.Username!)?.groups.push(g.GroupName!);
        memberToken = members.NextToken;
      } while (memberToken);
    }
    groupToken = page.NextToken;
  } while (groupToken);
  return [...users.values()];
}

async function loadIdentityUsers(doc: DynamoDBDocumentClient, table: string, tenants: string[]): Promise<IdentityUserRow[]> {
  const out: IdentityUserRow[] = [];
  for (const tenantId of tenants) {
    let key: Record<string, unknown> | undefined;
    do {
      const page = await doc.send(
        new QueryCommand({
          TableName: table,
          KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
          FilterExpression: 'entityType = :user',
          ExpressionAttributeValues: { ':t': tenantId, ':p': 'USER#', ':user': 'USER' },
          ExclusiveStartKey: key,
        }),
      );
      for (const item of page.Items ?? []) out.push(item as IdentityUserRow);
      key = page.LastEvaluatedKey;
    } while (key);
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cognito = new CognitoIdentityProviderClient({ region: args.region });
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));

  const users = forTenant(await loadPool(cognito, args.userPoolId), args.tenant);
  const identityUsers = await loadIdentityUsers(doc, args.identityTable, tenantsNamed(users));
  const events = inWindow(
    args.trailFiles.flatMap((f) => parseTrailEvents(readFileSync(f, 'utf8'))),
    args.since,
  );
  const findings = compare(users, identityUsers, events, args.userPoolId);
  const counts = summarize(findings);

  mkdirSync(args.out, { recursive: true });
  const rawPath = join(args.out, `identity-claims-forensics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(rawPath, JSON.stringify({ since: args.since, findings }, null, 2), { mode: 0o600 });

  console.log(`users=${users.length} identityUsers=${identityUsers.length} trailEvents=${events.length}`);
  console.log(`trail=${args.skipTrail ? 'SKIPPED (checked another way)' : `${args.trailFiles.length} file(s)`}`);
  for (const c of CHECKS) console.log(`${c}=${counts[c]}`);
  process.stderr.write(`[identity-claims-forensics] raw rows: ${rawPath} (private; do not commit)\n`);
  process.exit(findings.length === 0 ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[identity-claims-forensics] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
