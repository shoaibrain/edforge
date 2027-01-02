import { createHash, randomUUID } from 'crypto';
import { ConflictException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { flag } from '@app/common-utils';
import { emailInUse } from '../errors/email-in-use';
import type { RequestContext } from '../entities/base.entity';
import type { Staff } from '../entities/staff.entity';
import type { User } from '../entities/user.entity';
import type { DynamoDBClientService } from './dynamodb-client.service';
import { effectiveSchoolRoles, type RoleAssignment } from '../entities/role-assignment.entity';
import { queryEveryPage } from './query-pages';
import { StaffReadScopeService } from './staff-read-scope.service';
import { matchKeys, samePersonCandidates, type ExistingRecord, type PersonFacts, type SamePersonCandidate } from './same-person';

/** Its own class so that callers that treat a conflict as "the email is taken" can let these through. */
export class SamePersonRefusal extends ConflictException {}

const unanswered = (candidates: SamePersonCandidate[]) => new SamePersonRefusal({
  code: 'SAME_PERSON_UNANSWERED', message: 'Someone here may already be this person. Say whether they are the same', candidates,
});

/** A create that crashed must not block the same person for long. */
const LOCK_MS = 60_000;

const pairKey = (a: string, b: string) => `PERSON_DIFFERENT#${[a, b].sort().join('#')}`;

/** Rows that hold one match key each while a create runs, so that two admins cannot both add the person. */
async function lock(ddb: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string, keys: string[]) {
  if (!keys.length) return async () => undefined;
  const TableName = ddb.getTableName();
  const owner = randomUUID();
  const now = Date.now();
  const entityKeys = [...new Set(keys)].map((k) => `PERSON_LOCK#${createHash('sha256').update(k).digest('hex')}`);
  try {
    await ddb.transactWrite(client, entityKeys.map((entityKey) => ({
      Put: {
        TableName,
        Item: { tenantId, entityKey, entityType: 'PERSON_LOCK', owner, expiresAt: now + LOCK_MS, ttl: Math.ceil((now + LOCK_MS) / 1000) },
        ConditionExpression: 'attribute_not_exists(entityKey) OR expiresAt < :now',
        ExpressionAttributeValues: { ':now': now },
      },
    })));
  } catch (err) {
    if ((err as Error).name !== 'TransactionCanceledException') throw err;
    throw new SamePersonRefusal({ code: 'SAME_PERSON_BEING_ADDED', message: 'This person is being added right now. Try again in a moment' });
  }
  return async () => {
    await ddb.transactWrite(client, entityKeys.map((entityKey) => ({
      Delete: {
        TableName,
        Key: { tenantId, entityKey },
        ConditionExpression: '#owner = :owner',
        ExpressionAttributeNames: { '#owner': 'owner' },
        ExpressionAttributeValues: { ':owner': owner },
      },
    }))).catch(() => undefined); // The lock expires by itself.
  };
}

/** Every staff record and login of the school account, archived ones included. */
async function records(ddb: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string): Promise<ExistingRecord[]> {
  const read = <T>(prefix: string, type: string) =>
    queryEveryPage<T>(ddb, client, tenantId, prefix, 'entityType = :type', { ':type': type }, 500, true);
  const [staff, users] = await Promise.all([read<Staff>('STAFF#', 'STAFF'), read<User>('USER#', 'USER')]);
  return [
    ...staff.map((s): ExistingRecord => ({
      kind: 'staff', id: s.staffId, linkedId: s.userId, archived: !!s.archivedAt,
      firstName: s.firstName, lastName: s.lastSurname, email: s.email, phone: s.phone, birthDate: s.birthDate, staffCode: s.staffUniqueId,
      schoolIds: StaffReadScopeService.schoolsOf(s),
    })),
    ...users.map((u): ExistingRecord => ({
      kind: 'login', id: u.userId, linkedId: u.staffId,
      firstName: u.firstName, lastName: u.lastName, email: u.email, phone: u.phone,
    })),
  ];
}

const enabled = async () => (await flag('identity', 'samePersonCheck')) === 'on';

export interface Unanswered {
  candidates: SamePersonCandidate[];
  /** A match the asker may not read: only an account admin can answer it. */
  needsAdmin: boolean;
}

/**
 * Who is still unanswered for a subject. An account admin sees and answers
 * everything. Anyone else is shown, and may answer for, staff at their own
 * schools, without birth date or personal phone; a login that matches nothing
 * (no name) is not theirs to identify.
 */
async function asker(ddb: DynamoDBClientService, context: RequestContext) {
  const admin = context.globalRole === 'TenantAdmin';
  const schools = admin ? new Set<string>() : await new StaffReadScopeService(ddb).staffSchools(context);
  return (subject: PersonFacts, all: ExistingRecord[], answered: Set<string>): Unanswered => {
    const found = samePersonCandidates(subject, all)
      .filter((c) => admin || c.matchedOn.some((reason) => reason !== 'unnamed_login'));
    const readable = (c: SamePersonCandidate) => admin || !!c.schoolIds?.some((id) => schools.has(id));
    const open = found.filter((c) => !readable(c) || !(answered.has(c.id) || (c.linkedId && answered.has(c.linkedId))));
    return {
      candidates: open.filter(readable).map(({ schoolIds, phone, birthDate, ...rest }) => (admin ? { ...rest, phone, birthDate } : rest)),
      needsAdmin: !open.every(readable),
    };
  };
}

/** Asks without creating, for a preview. Reads the records once for any number of subjects. */
export async function samePersonPreview(ddb: DynamoDBClientService, context: RequestContext) {
  if (!(await enabled())) return (): Unanswered => ({ candidates: [], needsAdmin: false });
  const [all, ask] = await Promise.all([
    records(ddb, await ddb.getClient(context.tenantId, context.jwtToken), context.tenantId),
    asker(ddb, context),
  ]);
  return (subject: PersonFacts, differentFrom: string[] = []) => ask(subject, all, new Set(differentFrom));
}

/**
 * Runs `create` only once the admin has said, for every existing record that
 * could be this person, that it is someone else. Behind `identity.samePersonCheck`
 * until the web app can put the question.
 */
export async function withSamePersonCheck<T>(
  ddb: DynamoDBClientService,
  context: RequestContext,
  input: {
    subject: PersonFacts;
    /** The record being acted on, when it already exists (Give a login). */
    subjectId?: string;
    differentFrom?: string[];
    /** The existing record the request already says is this person: it is linked, not copied. */
    sameAs?: string;
    /** True when `create` is going to refuse anyway, so there is nothing to ask about. */
    createsNobody?: () => Promise<boolean>;
  },
  create: () => Promise<T>,
  idOf: (created: T) => string,
): Promise<T> {
  if (!(await enabled()) || (await input.createsNobody?.())) return create();
  const { tenantId } = context;
  const client = await ddb.getClient(tenantId, context.jwtToken);
  const release = await lock(ddb, client, tenantId, matchKeys(input.subject));
  try {
    const answered = new Set([...(input.differentFrom ?? []), input.subjectId, input.sameAs].filter((id): id is string => !!id));
    if (input.subjectId) {
      const pairs = await queryEveryPage<{ ids: string[] }>(ddb, client, tenantId, 'PERSON_DIFFERENT#');
      for (const { ids } of pairs) if (ids.includes(input.subjectId)) ids.forEach((id) => answered.add(id));
    }
    const all = await records(ddb, client, tenantId);
    const open = (await asker(ddb, context))(input.subject, all, answered);
    if (open.needsAdmin) {
      throw new SamePersonRefusal({ code: 'SAME_PERSON_NEEDS_ADMIN', message: 'Someone in this school account may already be this person. Ask an account admin to add them' });
    }
    if (open.candidates.length) throw unanswered(open.candidates);

    const created = await create();
    const id = idOf(created);
    const now = new Date().toISOString();
    for (const other of (input.differentFrom ?? []).filter((o) => o !== id && all.some((r) => r.id === o))) {
      await ddb.putItem(client, {
        tenantId, entityKey: pairKey(id, other), entityType: 'PERSON_DIFFERENT', ids: [id, other], createdAt: now, createdBy: context.userId,
      });
    }
    return created;
  } finally {
    await release();
  }
}

/**
 * A parent account for an email that already signs in gives that login a
 * child, so it is asked about too: a mistyped or shared address must not do it
 * silently. A parent under the same name (a second child, or a retry) is the
 * same person already.
 */
export async function assertSameParent(
  ddb: DynamoDBClientService,
  context: RequestContext,
  request: { firstName: string; lastName: string; samePerson?: { differentFrom: string[]; sameAs?: string } },
  login: User,
): Promise<void> {
  if (!(await enabled()) || request.samePerson?.sameAs === login.userId) return;
  if (request.samePerson?.differentFrom.includes(login.userId)) throw emailInUse();
  const name = (first?: string, last?: string) => `${first ?? ''} ${last ?? ''}`.normalize('NFC').trim().toLocaleLowerCase();
  if (name(request.firstName, request.lastName) === name(login.firstName, login.lastName)) {
    const client = await ddb.getClient(context.tenantId, context.jwtToken);
    const roles = await ddb.query<RoleAssignment>(client, context.tenantId, `USER#${login.userId}#ROLE#`, 'isActive = :a', { ':a': true });
    if (roles.items.some((r) => effectiveSchoolRoles(r).includes('Parent'))) return;
  }
  // Only an account admin is shown another person's login.
  if (context.globalRole !== 'TenantAdmin') {
    throw new SamePersonRefusal({ code: 'SAME_PERSON_NEEDS_ADMIN', message: 'Someone in this school account may already be this person. Ask an account admin to add them' });
  }
  const { userId, firstName, lastName, email } = login;
  throw unanswered([{ kind: 'login', id: userId, firstName, lastName, email, matchedOn: ['email'] }]);
}
