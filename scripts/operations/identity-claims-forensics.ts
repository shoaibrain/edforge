/// <reference types="node" />
/**
 * Identity claims forensics (FIN-H.2, S-01) — read-only.
 *
 * Checks that what the tenant user pool says about each user agrees with the
 * identity service. Findings (exit 2):
 *
 *   MISSING_TENANT_ATTRIBUTE      the user has no custom:tenantId
 *   NOT_IN_TENANT_GROUP           the user is not in the group named by its custom:tenantId
 *   IN_OTHER_TENANT_GROUP         the user is in another tenant's group
 *   NO_IDENTITY_USER              no identity USER row matches a user past first sign-in
 *   IDENTITY_TENANT_MISMATCH      no USER row under the user's custom:tenantId, but one elsewhere
 *   IDENTITY_ROWS_MULTI_TENANT    the user has USER rows under more than one tenant
 *   IDENTITY_ROW_NOT_IN_POOL      a USER row whose sub and username are not in the pool
 *   LOGIN_HISTORY_OTHER_TENANT    login history under a tenant other than the user's own
 *   ROLE_MISMATCH                 custom:userRole differs from the USER row's globalRole
 *   TENANT_METADATA_MISMATCH      custom:tenantTier / custom:tenantName differ from METADATA
 *   CLIENT_ATTRIBUTE_WRITE        CloudTrail holds a successful client-side write of a custom
 *                                 attribute, or of attributes CloudTrail does not name
 *
 * Reported separately, not findings (exit unaffected):
 *
 *   NOT_SIGNED_IN_YET             no USER row, and the user is still FORCE_CHANGE_PASSWORD
 *                                 (admin-created users get their row on first sign-in)
 *   ROLE_LEGACY_NAME              a legacy role name the services already map (StandardUser)
 *   CLIENT_ATTRIBUTE_WRITE_REFUSED  CloudTrail holds a client-side write that was refused
 *   CLIENT_EMAIL_CHANGE           a successful client-side write that names only `email`
 *   CLIENT_STANDARD_ATTRIBUTE_WRITE a successful client-side write naming standard attributes only
 *   EXPECTED_TEST_EVENT           an event matched by --expect-event (the runbook's acceptance test)
 *
 * Tenant groups are named by tenant id (tenant-lifecycle provisioner). The
 * identity table is Queried one tenant partition at a time, for every tenant
 * the pool names plus --tenant; it is never Scanned. --tenant narrows the
 * report to findings that involve that tenant, but every comparison still
 * sees every partition loaded, so rows in other tenants are not hidden.
 *
 * CloudTrail is read from files, one per event name, so this script needs no
 * CloudTrail client:
 *
 *   OUT=${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}
 *   for E in UpdateUserAttributes SignUp RespondToAuthChallenge; do
 *     aws cloudtrail lookup-events --region <region> --start-time <since> \
 *       --lookup-attributes AttributeKey=EventName,AttributeValue=$E \
 *       --output json > "$OUT/trail-$E.json"
 *   done
 *
 * LookupEvents returns management events of the last 90 days only. A --since
 * older than that is refused unless --trail-source names the store that holds
 * the older events (lake or s3) and the files were exported from it. If these
 * Cognito calls are recorded as data events in this account, query the
 * trail's S3 or Lake store too; an empty file alone is not proof of absence.
 *
 * Usage (read-only — makes NO writes to AWS):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-claims-forensics.ts \
 *     --user-pool-id <pool> --region <region> --identity-table edforge-identity-basic \
 *     --since 2026-08-15 \
 *     --trail-events UpdateUserAttributes=$OUT/trail-UpdateUserAttributes.json,SignUp=$OUT/trail-SignUp.json,RespondToAuthChallenge=$OUT/trail-RespondToAuthChallenge.json \
 *     [--trail-source lookup-events|lake|s3] [--tenant <tenantId>] [--out <dir>]
 *     [--expect-event <username>@<ISO time>[,…]]
 *
 * `--expect-event` names a client-side call made on purpose (the acceptance
 * test after FIN-H.1): an event for that user within 10 minutes of that time
 * is reported as EXPECTED_TEST_EVENT, not as a finding, but only when the call
 * was refused or names no `custom:` attribute. A successful call that writes a
 * custom attribute, or whose attribute names CloudTrail did not record, stays
 * a finding.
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
  | 'IDENTITY_ROWS_MULTI_TENANT'
  | 'IDENTITY_ROW_NOT_IN_POOL'
  | 'LOGIN_HISTORY_OTHER_TENANT'
  | 'ROLE_MISMATCH'
  | 'TENANT_METADATA_MISMATCH'
  | 'CLIENT_ATTRIBUTE_WRITE';

export type Note =
  | 'NOT_SIGNED_IN_YET'
  | 'ROLE_LEGACY_NAME'
  | 'CLIENT_ATTRIBUTE_WRITE_REFUSED'
  | 'CLIENT_EMAIL_CHANGE'
  | 'CLIENT_STANDARD_ATTRIBUTE_WRITE'
  | 'EXPECTED_TEST_EVENT';

export const CHECKS: Check[] = [
  'MISSING_TENANT_ATTRIBUTE',
  'NOT_IN_TENANT_GROUP',
  'IN_OTHER_TENANT_GROUP',
  'NO_IDENTITY_USER',
  'IDENTITY_TENANT_MISMATCH',
  'IDENTITY_ROWS_MULTI_TENANT',
  'IDENTITY_ROW_NOT_IN_POOL',
  'LOGIN_HISTORY_OTHER_TENANT',
  'ROLE_MISMATCH',
  'TENANT_METADATA_MISMATCH',
  'CLIENT_ATTRIBUTE_WRITE',
];

export const NOTES: Note[] = [
  'NOT_SIGNED_IN_YET',
  'ROLE_LEGACY_NAME',
  'CLIENT_ATTRIBUTE_WRITE_REFUSED',
  'CLIENT_EMAIL_CHANGE',
  'CLIENT_STANDARD_ATTRIBUTE_WRITE',
  'EXPECTED_TEST_EVENT',
];

/** An expected client-side call: --expect-event <username>@<time>. */
export interface ExpectedEvent {
  username: string;
  at: string;
}
const EXPECTED_WINDOW_MS = 10 * 60 * 1000;

/** The event names whose client-side calls can carry user attributes. */
export const TRAIL_EVENT_NAMES = ['UpdateUserAttributes', 'SignUp', 'RespondToAuthChallenge'] as const;
export type TrailEventName = (typeof TRAIL_EVENT_NAMES)[number];

/** Legacy role names the services map to a current one (libs/auth jwt.strategy). */
const LEGACY_ROLES: Record<string, string> = { StandardUser: 'TenantUser' };

export interface PoolUser {
  username: string;
  sub?: string;
  enabled?: boolean;
  status?: string;
  createdAt?: string;
  lastModifiedAt?: string;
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
  lastLoginAt?: string;
}

export interface LoginHistoryRow {
  tenantId: string;
  userId: string;
  timestamp?: string;
}

export interface TenantMetadataRow {
  tenantId: string;
  name?: string;
  tier?: string;
}

export interface TrailEvent {
  eventName: string;
  eventTime?: string;
  /** The user the call acted on, when CloudTrail names one. */
  username?: string;
  sub?: string;
  userPoolId?: string;
  /** Set when the call was refused. */
  errorCode?: string;
  /** For RespondToAuthChallenge: whether the response named a custom attribute. */
  writesCustomAttribute?: boolean;
  /** For UpdateUserAttributes / SignUp: the attribute names, when CloudTrail shows them. */
  attributeNames?: string[];
}

export interface UserContext {
  enabled?: boolean;
  status?: string;
  createdAt?: string;
  lastModifiedAt?: string;
}

export interface Finding {
  check: Check | Note;
  username?: string;
  tenantId?: string;
  /** Every tenant the finding involves; --tenant matches against these. */
  tenants: string[];
  user?: UserContext;
  detail: string;
}

export interface Inputs {
  users: PoolUser[];
  identityUsers: IdentityUserRow[];
  loginHistory?: LoginHistoryRow[];
  metadata?: TenantMetadataRow[];
  events: TrailEvent[];
  userPoolId?: string;
  expected?: ExpectedEvent[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Groups named by a tenant id are tenant groups; any other group is ignored. */
export const isTenantGroup = (name: string): boolean => UUID.test(name);

const isNote = (c: Check | Note): c is Note => (NOTES as string[]).includes(c);

const contextOf = (u: PoolUser): UserContext => ({
  enabled: u.enabled,
  status: u.status,
  createdAt: u.createdAt,
  lastModifiedAt: u.lastModifiedAt,
});

const uniq = (xs: (string | undefined)[]): string[] => [...new Set(xs.filter((x): x is string => !!x))].sort();

function sameRole(poolRole: string, identityRole: string): 'same' | 'legacy' | 'different' {
  if (poolRole === identityRole) return 'same';
  if (LEGACY_ROLES[poolRole] === identityRole) return 'legacy';
  return 'different';
}

export function compare(input: Inputs): Finding[] {
  const { users, identityUsers, loginHistory = [], metadata = [], events, userPoolId, expected = [] } = input;

  // Every row is kept: one user may have rows under several tenants.
  const rowsBySub = new Map<string, IdentityUserRow[]>();
  const rowsByUsername = new Map<string, IdentityUserRow[]>();
  for (const row of identityUsers) {
    if (row.cognitoSub) rowsBySub.set(row.cognitoSub, [...(rowsBySub.get(row.cognitoSub) ?? []), row]);
    if (row.cognitoUsername) rowsByUsername.set(row.cognitoUsername, [...(rowsByUsername.get(row.cognitoUsername) ?? []), row]);
  }
  const metadataByTenant = new Map(metadata.map((m) => [m.tenantId, m]));
  const poolSubs = new Set(users.map((u) => u.sub).filter((s): s is string => !!s));
  const poolUsernames = new Set(users.map((u) => u.username));
  const poolBySub = new Map(users.filter((u) => u.sub).map((u) => [u.sub as string, u]));
  const poolByUsername = new Map(users.map((u) => [u.username, u]));

  const out: Finding[] = [];
  const push = (f: Omit<Finding, 'tenants'> & { tenants?: (string | undefined)[] }) =>
    out.push({ ...f, tenants: uniq([...(f.tenants ?? []), f.tenantId]) });

  for (const u of users) {
    const tenantId = u.attributes['custom:tenantId'];
    const role = u.attributes['custom:userRole'] ?? '';
    const tenantGroups = u.groups.filter(isTenantGroup);
    const user = contextOf(u);

    if (!tenantId) {
      push({ check: 'MISSING_TENANT_ATTRIBUTE', username: u.username, user, tenants: tenantGroups, detail: 'no custom:tenantId' });
    } else if (!u.groups.includes(tenantId)) {
      push({ check: 'NOT_IN_TENANT_GROUP', username: u.username, tenantId, user, detail: 'not a member of its tenant group' });
    }
    const others = tenantGroups.filter((g) => g !== tenantId);
    if (others.length > 0) {
      push({
        check: 'IN_OTHER_TENANT_GROUP',
        username: u.username,
        tenantId,
        tenants: others,
        user,
        detail: `member of ${others.length} other tenant group(s): ${others.join(' ')}`,
      });
    }

    const rows = uniqueRows([...(u.sub ? rowsBySub.get(u.sub) ?? [] : []), ...(rowsByUsername.get(u.username) ?? [])]);
    const rowTenants = uniq(rows.map((r) => r.tenantId));

    if (rows.length === 0) {
      // Users created by an admin API stay FORCE_CHANGE_PASSWORD until their first sign-in,
      // which is when the identity service writes their USER row.
      const neverSignedIn = u.status === 'FORCE_CHANGE_PASSWORD';
      push({
        check: neverSignedIn ? 'NOT_SIGNED_IN_YET' : 'NO_IDENTITY_USER',
        username: u.username,
        tenantId,
        user,
        detail: neverSignedIn
          ? 'no identity USER row; the user has not completed a first sign-in'
          : `no identity USER row by sub or username (status ${u.status ?? 'unknown'})`,
      });
    } else {
      if (rowTenants.length > 1) {
        push({
          check: 'IDENTITY_ROWS_MULTI_TENANT',
          username: u.username,
          tenantId,
          tenants: rowTenants,
          user,
          detail: `USER rows under ${rowTenants.length} tenants: ${rowTenants.join(' ')}`,
        });
      }
      const own = rows.find((r) => r.tenantId === tenantId);
      if (tenantId && !own) {
        push({
          check: 'IDENTITY_TENANT_MISMATCH',
          username: u.username,
          tenantId,
          tenants: rowTenants,
          user,
          detail: `no USER row under its tenant; rows under ${rowTenants.join(' ')}`,
        });
      }
      for (const row of own ? [own] : rows) {
        const verdict = sameRole(role, row.globalRole ?? '');
        if (verdict === 'same') continue;
        push({
          check: verdict === 'legacy' ? 'ROLE_LEGACY_NAME' : 'ROLE_MISMATCH',
          username: u.username,
          tenantId,
          tenants: [row.tenantId],
          user,
          detail: `pool role ${role || '(none)'} vs identity globalRole ${row.globalRole ?? '(none)'} under ${row.tenantId}`,
        });
      }
    }

    const strayLogins = uniq(loginHistory.filter((l) => l.userId === u.sub && l.tenantId !== tenantId).map((l) => l.tenantId));
    if (strayLogins.length > 0) {
      push({
        check: 'LOGIN_HISTORY_OTHER_TENANT',
        username: u.username,
        tenantId,
        tenants: strayLogins,
        user,
        detail: `login history under ${strayLogins.join(' ')}`,
      });
    }

    const meta = tenantId ? metadataByTenant.get(tenantId) : undefined;
    if (meta) {
      const tier = u.attributes['custom:tenantTier'];
      const name = u.attributes['custom:tenantName'];
      const diffs: string[] = [];
      if (tier && meta.tier && tier.toUpperCase() !== meta.tier.toUpperCase()) diffs.push(`tier ${tier} vs ${meta.tier}`);
      if (name && meta.name && name !== meta.name) diffs.push(`name ${name} vs ${meta.name}`);
      if (diffs.length > 0) {
        push({ check: 'TENANT_METADATA_MISMATCH', username: u.username, tenantId, user, detail: diffs.join('; ') });
      }
    }
  }

  for (const row of identityUsers) {
    const inPool = (row.cognitoSub && poolSubs.has(row.cognitoSub)) || (row.cognitoUsername && poolUsernames.has(row.cognitoUsername));
    if (!inPool) {
      push({
        check: 'IDENTITY_ROW_NOT_IN_POOL',
        username: row.cognitoUsername,
        tenantId: row.tenantId,
        detail: `USER row ${row.userId} matches no pool user (status ${row.status ?? 'unknown'})`,
      });
    }
  }

  for (const e of events) {
    if (userPoolId && e.userPoolId && e.userPoolId !== userPoolId) continue;
    if (e.eventName === 'RespondToAuthChallenge' && !e.writesCustomAttribute) continue;
    // The pool user the call acted on, so the finding carries that user's tenants.
    const actor =
      (e.sub ? poolBySub.get(e.sub) : undefined) ??
      (e.username ? poolByUsername.get(e.username) ?? poolBySub.get(e.username) : undefined);
    const who = actor?.username ?? e.username ?? e.sub;
    const check = writeCheck(e);
    // A successful write that names a custom attribute, or whose attribute
    // names CloudTrail did not record, is never excused by --expect-event.
    const excusable = check !== 'CLIENT_ATTRIBUTE_WRITE';
    const isExpected =
      excusable &&
      expected.some(
        (x) =>
          (x.username === who || x.username === e.username) &&
          !!e.eventTime &&
          Math.abs(Date.parse(e.eventTime) - Date.parse(x.at)) <= EXPECTED_WINDOW_MS,
      );
    push({
      check: isExpected ? 'EXPECTED_TEST_EVENT' : check,
      username: who,
      tenantId: actor?.attributes['custom:tenantId'],
      tenants: actor ? actor.groups.filter(isTenantGroup) : [],
      user: actor ? contextOf(actor) : undefined,
      detail: `${e.eventName} at ${e.eventTime ?? 'unknown time'}${e.errorCode ? ` refused (${e.errorCode})` : ''}`,
    });
  }
  return out;
}

/** What a client-side call wrote, as far as CloudTrail says. Unnamed attributes count as a finding. */
export function writeCheck(e: TrailEvent): Check | Note {
  if (e.errorCode) return 'CLIENT_ATTRIBUTE_WRITE_REFUSED';
  const names = e.attributeNames;
  if (!names || names.length === 0) return 'CLIENT_ATTRIBUTE_WRITE';
  if (names.some((n) => n.startsWith('custom:'))) return 'CLIENT_ATTRIBUTE_WRITE';
  if (names.every((n) => n === 'email')) return 'CLIENT_EMAIL_CHANGE';
  return 'CLIENT_STANDARD_ATTRIBUTE_WRITE';
}

function uniqueRows(rows: IdentityUserRow[]): IdentityUserRow[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = `${r.tenantId}#${r.userId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function summarize(findings: Finding[]): { findings: Record<Check, number>; notes: Record<Note, number> } {
  const f = Object.fromEntries(CHECKS.map((c) => [c, 0])) as Record<Check, number>;
  const n = Object.fromEntries(NOTES.map((c) => [c, 0])) as Record<Note, number>;
  for (const x of findings) {
    if (isNote(x.check)) n[x.check]++;
    else f[x.check]++;
  }
  return { findings: f, notes: n };
}

export const countsAsFinding = (f: Finding): boolean => !isNote(f.check);

/**
 * Narrows the REPORT to one tenant; the comparison itself saw every partition
 * loaded. A finding tied to no tenant is always kept: it cannot be ruled out.
 */
export function forTenant(findings: Finding[], tenant?: string): Finding[] {
  if (!tenant) return findings;
  return findings.filter((f) => f.tenants.length === 0 || f.tenants.includes(tenant));
}

/** Every tenant id the pool names, by attribute or by group, plus any extra. */
export function tenantsNamed(users: PoolUser[], extra: (string | undefined)[] = []): string[] {
  const set = new Set<string>();
  for (const u of users) {
    const t = u.attributes['custom:tenantId'];
    if (t) set.add(t);
    for (const g of u.groups) if (isTenantGroup(g)) set.add(g);
  }
  for (const t of extra) if (t) set.add(t);
  return [...set].sort();
}

/** Attribute names from `userAttributes` as CloudTrail records it: [{name, value}] or {name: value}. */
function namesOf(attrs: unknown): string[] | undefined {
  if (Array.isArray(attrs)) {
    const names = attrs.map((a) => (a && typeof a === 'object' ? (a as { name?: unknown }).name : undefined));
    return names.every((n) => typeof n === 'string') && names.length > 0 ? (names as string[]) : undefined;
  }
  if (attrs && typeof attrs === 'object') {
    const names = Object.keys(attrs);
    return names.length > 0 ? names : undefined;
  }
  return undefined;
}

/** Reads `aws cloudtrail lookup-events --output json` output (or an export with the same shape). */
export function parseTrailEvents(json: string): TrailEvent[] {
  const doc = JSON.parse(json) as { Events?: Array<Record<string, any>> };
  const out: TrailEvent[] = [];
  for (const e of doc.Events ?? []) {
    const name = e.EventName as string | undefined;
    if (!name || !(TRAIL_EVENT_NAMES as readonly string[]).includes(name)) continue;
    let inner: Record<string, any> = {};
    try {
      inner = e.CloudTrailEvent ? JSON.parse(e.CloudTrailEvent) : {};
    } catch {
      inner = {};
    }
    const extra = inner.additionalEventData ?? {};
    const responses = inner.requestParameters?.challengeResponses;
    const writesCustomAttribute =
      name === 'RespondToAuthChallenge'
        ? !!responses && typeof responses === 'object' && Object.keys(responses).some((k) => k.startsWith('userAttributes.custom:'))
        : undefined;
    const attributeNames = name === 'RespondToAuthChallenge' ? undefined : namesOf(inner.requestParameters?.userAttributes);
    out.push({
      eventName: name,
      eventTime: e.EventTime ? String(e.EventTime) : inner.eventTime,
      username: e.Username ?? inner.requestParameters?.username,
      sub: extra.sub,
      userPoolId: extra.userPoolId ?? inner.requestParameters?.userPoolId,
      errorCode: inner.errorCode ?? e.ErrorCode ?? undefined,
      ...(writesCustomAttribute === undefined ? {} : { writesCustomAttribute }),
      ...(attributeNames ? { attributeNames } : {}),
    });
  }
  return out;
}

export interface TrailCoverage {
  eventName: string;
  count: number;
  refused: number;
  earliest?: string;
  latest?: string;
}

/** Per event name: how many events, how many refused, and the time span the file covers. */
export function trailCoverage(byName: Record<string, TrailEvent[]>): TrailCoverage[] {
  return Object.keys(byName)
    .sort()
    .map((eventName) => {
      const times = byName[eventName]
        .map((e) => e.eventTime)
        .filter((t): t is string => !!t && !Number.isNaN(Date.parse(t)))
        .sort((a, b) => Date.parse(a) - Date.parse(b));
      return {
        eventName,
        count: byName[eventName].length,
        refused: byName[eventName].filter((e) => e.errorCode).length,
        earliest: times[0],
        latest: times[times.length - 1],
      };
    });
}

export type TrailSource = 'lookup-events' | 'lake' | 's3';
export const LOOKUP_EVENTS_DAYS = 90;

export interface Args {
  userPoolId: string;
  region: string;
  identityTable: string;
  since: string;
  tenant?: string;
  trailFiles: Partial<Record<TrailEventName, string>>;
  trailSource: TrailSource;
  skipTrail: boolean;
  out: string;
  expected: ExpectedEvent[];
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env, now = new Date()): Args {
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
  if (!since || Number.isNaN(Date.parse(since))) throw new Error('--since must be a date, e.g. 2026-08-15');

  const trailSource = (get('--trail-source') ?? 'lookup-events') as TrailSource;
  if (!['lookup-events', 'lake', 's3'].includes(trailSource)) throw new Error('--trail-source must be lookup-events, lake or s3');

  const trail = get('--trail-events');
  const skipTrail = argv.includes('--skip-trail');
  if (!trail && !skipTrail) throw new Error('Pass --trail-events <Event=file,...>, or --skip-trail if the trail is checked another way');
  if (trail && skipTrail) throw new Error('Pass --trail-events or --skip-trail, not both');

  const trailFiles: Partial<Record<TrailEventName, string>> = {};
  if (trail) {
    for (const part of trail.split(',').map((s) => s.trim()).filter(Boolean)) {
      const eq = part.indexOf('=');
      const name = part.slice(0, eq) as TrailEventName;
      if (eq <= 0 || !(TRAIL_EVENT_NAMES as readonly string[]).includes(name)) {
        throw new Error(`--trail-events entries are <EventName>=<file>, EventName one of ${TRAIL_EVENT_NAMES.join(', ')}`);
      }
      trailFiles[name] = part.slice(eq + 1);
    }
    const missing = TRAIL_EVENT_NAMES.filter((n) => !trailFiles[n]);
    if (missing.length > 0) throw new Error(`--trail-events has no file for ${missing.join(', ')}; every event name must be covered`);
    const ageDays = (now.getTime() - Date.parse(since)) / 86_400_000;
    if (trailSource === 'lookup-events' && ageDays > LOOKUP_EVENTS_DAYS) {
      throw new Error(
        `--since is ${Math.floor(ageDays)} days back; LookupEvents covers ${LOOKUP_EVENTS_DAYS}. ` +
          'Export older events from the trail store and pass --trail-source lake|s3',
      );
    }
  }

  return {
    userPoolId,
    region,
    identityTable,
    since,
    tenant: get('--tenant'),
    trailFiles,
    trailSource,
    skipTrail,
    out: get('--out') ?? env.EDFORGE_DEPLOY_LOG_DIR ?? '/tmp/edforge-deploys',
    expected: parseExpected(get('--expect-event')),
  };
}

/** `<username>@<ISO time>[,…]`; the username may itself contain '@', so the last one splits. */
export function parseExpected(value: string | undefined): ExpectedEvent[] {
  if (!value) return [];
  return value.split(',').map((part) => {
    const at = part.lastIndexOf('@');
    const username = part.slice(0, at).trim();
    const time = part.slice(at + 1).trim();
    if (at <= 0 || !username || Number.isNaN(Date.parse(time))) {
      throw new Error('--expect-event entries are <username>@<ISO time>, e.g. test-user@2026-11-14T10:00:00Z');
    }
    return { username, at: time };
  });
}

/** Events before --since are outside the window being examined. */
export function inWindow(events: TrailEvent[], since: string): TrailEvent[] {
  const from = Date.parse(since);
  return events.filter((e) => !e.eventTime || Number.isNaN(Date.parse(e.eventTime)) || Date.parse(e.eventTime) >= from);
}

/** Error text can carry ARNs and account ids; neither belongs on a terminal that may be pasted. */
export function redact(message: string): string {
  return message
    .replace(/arn:aws[a-z-]*:[^\s"',)]*/gi, 'arn:<redacted>')
    .replace(/\b[a-z]{2}(?:-[a-z]+)+-\d_[A-Za-z0-9]+\b/g, '<pool>')
    .replace(/\b\d{12}\b/g, '<account>');
}

interface Sender {
  send(command: unknown): Promise<any>;
}

const iso = (d: unknown): string | undefined => (d instanceof Date ? d.toISOString() : d ? String(d) : undefined);

export async function loadPool(cognito: Sender, userPoolId: string): Promise<PoolUser[]> {
  const users = new Map<string, PoolUser>();
  let token: string | undefined;
  do {
    const page = await cognito.send(new ListUsersCommand({ UserPoolId: userPoolId, PaginationToken: token }));
    for (const u of page.Users ?? []) {
      const attributes = Object.fromEntries((u.Attributes ?? []).map((a: { Name: string; Value?: string }) => [a.Name, a.Value ?? '']));
      users.set(u.Username, {
        username: u.Username,
        sub: attributes.sub,
        enabled: u.Enabled,
        status: u.UserStatus,
        createdAt: iso(u.UserCreateDate),
        lastModifiedAt: iso(u.UserLastModifiedDate),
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
          new ListUsersInGroupCommand({ UserPoolId: userPoolId, GroupName: g.GroupName, NextToken: memberToken }),
        );
        for (const m of members.Users ?? []) users.get(m.Username)?.groups.push(g.GroupName);
        memberToken = members.NextToken;
      } while (memberToken);
    }
    groupToken = page.NextToken;
  } while (groupToken);
  return [...users.values()];
}

export interface IdentityRows {
  users: IdentityUserRow[];
  loginHistory: LoginHistoryRow[];
  metadata: TenantMetadataRow[];
}

export async function loadIdentityRows(doc: Sender, table: string, tenants: string[]): Promise<IdentityRows> {
  const out: IdentityRows = { users: [], loginHistory: [], metadata: [] };
  for (const tenantId of tenants) {
    let key: Record<string, unknown> | undefined;
    do {
      const page = await doc.send(
        new QueryCommand({
          TableName: table,
          KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
          FilterExpression: 'entityType IN (:user, :login)',
          ExpressionAttributeValues: { ':t': tenantId, ':p': 'USER#', ':user': 'USER', ':login': 'LOGIN_HISTORY' },
          ExclusiveStartKey: key,
        }),
      );
      for (const item of page.Items ?? []) {
        if (item.entityType === 'USER') out.users.push(item as IdentityUserRow);
        else out.loginHistory.push(item as LoginHistoryRow);
      }
      key = page.LastEvaluatedKey;
    } while (key);

    const meta = await doc.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: 'tenantId = :t AND entityKey = :m',
        ExpressionAttributeValues: { ':t': tenantId, ':m': 'METADATA' },
      }),
    );
    for (const item of meta.Items ?? []) out.metadata.push({ tenantId, name: item.name, tier: item.tier });
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cognito = new CognitoIdentityProviderClient({ region: args.region });
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));

  const users = await loadPool(cognito, args.userPoolId);
  const rows = await loadIdentityRows(doc, args.identityTable, tenantsNamed(users, [args.tenant]));
  const byName: Record<string, TrailEvent[]> = {};
  for (const [name, file] of Object.entries(args.trailFiles)) {
    byName[name] = inWindow(parseTrailEvents(readFileSync(file as string, 'utf8')), args.since).filter((e) => e.eventName === name);
  }
  const all = compare({
    users,
    identityUsers: rows.users,
    loginHistory: rows.loginHistory,
    metadata: rows.metadata,
    events: Object.values(byName).flat(),
    userPoolId: args.userPoolId,
    expected: args.expected,
  });
  const report = forTenant(all, args.tenant);
  const { findings, notes } = summarize(report);

  mkdirSync(args.out, { recursive: true });
  const rawPath = join(args.out, `identity-claims-forensics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(rawPath, JSON.stringify({ since: args.since, tenant: args.tenant ?? null, findings: report }, null, 2), { mode: 0o600 });

  console.log(
    `users=${users.length} identityUsers=${rows.users.length} loginHistory=${rows.loginHistory.length} ` +
      `tenants=${rows.metadata.length}`,
  );
  if (args.skipTrail) {
    console.log('trail=SKIPPED (checked another way)');
  } else {
    console.log(`trail source=${args.trailSource}`);
    for (const c of trailCoverage(byName)) {
      console.log(`trail ${c.eventName}: events=${c.count} refused=${c.refused} earliest=${c.earliest ?? '-'} latest=${c.latest ?? '-'}`);
    }
  }
  for (const c of CHECKS) console.log(`${c}=${findings[c]}`);
  for (const n of NOTES) console.log(`note ${n}=${notes[n]}`);
  process.stderr.write(`[identity-claims-forensics] raw rows: ${rawPath} (private; do not commit)\n`);
  process.exit(report.some(countsAsFinding) ? 2 : 0);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[identity-claims-forensics] FATAL: ${redact(String((e as Error)?.message ?? e))}\n`);
    process.exit(1);
  });
}
