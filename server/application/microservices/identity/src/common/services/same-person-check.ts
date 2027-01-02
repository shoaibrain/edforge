import { createHash, randomUUID } from 'crypto';
import { ConflictException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { flag } from '@app/common-utils';
import type { RequestContext } from '../entities/base.entity';
import type { Staff } from '../entities/staff.entity';
import type { User } from '../entities/user.entity';
import type { DynamoDBClientService } from './dynamodb-client.service';
import { queryEveryPage } from './query-pages';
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
    })),
    ...users.map((u): ExistingRecord => ({
      kind: 'login', id: u.userId, linkedId: u.staffId,
      firstName: u.firstName, lastName: u.lastName, email: u.email, phone: u.phone,
    })),
  ];
}

/** Birth date and personal phone are for account admins; others see the name and work address. */
const shownTo = (context: RequestContext, candidates: SamePersonCandidate[]): SamePersonCandidate[] =>
  context.globalRole === 'TenantAdmin' ? candidates : candidates.map(({ phone, birthDate, ...rest }) => rest);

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
    /** Candidates that another rule of this create already refuses. */
    ignore?: (candidate: SamePersonCandidate) => boolean;
  },
  create: () => Promise<T>,
  idOf: (created: T) => string,
): Promise<T> {
  if ((await flag('identity', 'samePersonCheck')) !== 'on') return create();
  const { tenantId } = context;
  const client = await ddb.getClient(tenantId, context.jwtToken);
  const release = await lock(ddb, client, tenantId, matchKeys(input.subject));
  try {
    const answered = new Set([...(input.differentFrom ?? []), input.subjectId, input.sameAs].filter((id): id is string => !!id));
    if (input.subjectId) {
      const pairs = await queryEveryPage<{ ids: string[] }>(ddb, client, tenantId, 'PERSON_DIFFERENT#');
      for (const { ids } of pairs) if (ids.includes(input.subjectId)) ids.forEach((id) => answered.add(id));
    }
    const candidates = samePersonCandidates(input.subject, await records(ddb, client, tenantId));
    const open = candidates.filter((c) => !answered.has(c.id) && !(c.linkedId && answered.has(c.linkedId)) && !input.ignore?.(c));
    if (open.length) throw unanswered(shownTo(context, open));

    const created = await create();
    const id = idOf(created);
    const now = new Date().toISOString();
    for (const other of (input.differentFrom ?? []).filter((o) => o !== id && candidates.some((c) => c.id === o))) {
      await ddb.putItem(client, {
        tenantId, entityKey: pairKey(id, other), entityType: 'PERSON_DIFFERENT', ids: [id, other], createdAt: now, createdBy: context.userId,
      });
    }
    return created;
  } finally {
    await release();
  }
}
