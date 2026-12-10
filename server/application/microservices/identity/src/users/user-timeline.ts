import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { BadRequestException } from '@nestjs/common';
import { decodeKey, encodeKey } from '@app/common-utils';
import type {
  UserTimelineEntryDto,
  UserTimelinePageDto,
  UserTimelineQueryDto,
  UserTimelineSource,
} from '@aibrains/shared-types';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { PEOPLE_AUDIT_PREFIX, type PeopleAuditEntry } from '../common/entities/people-audit.entity';
import type { Session } from '../common/entities/session.entity';
import type { User } from '../common/entities/user.entity';
import { toEvent } from '../roles/people-audit.reader';
import { invitationDto, invitationPrefix, type UserInvitationRow } from './invitations';

export const TIMELINE_DEFAULT_LIMIT = 25;
// A source whose rows are sparse for this user (people audit rows are
// tenant-wide) stops after this many reads; the page then ends at what it
// has examined and the cursor resumes there.
const MAX_READS_PER_SOURCE = 5;
const MAX_SESSION_READS = 10;
const SESSION_PAGE = 500;

/** A place in the timeline. Newest first by time, then by entry id. */
interface Position {
  at: string;
  id: string;
}

interface Placed {
  pos: Position;
  entry: UserTimelineEntryDto;
}

function newestFirst(a: Position, b: Position): number {
  if (a.at !== b.at) return a.at < b.at ? 1 : -1;
  return a.id === b.id ? 0 : a.id < b.id ? 1 : -1;
}

const olderThan = (a: Position, b: Position): boolean => newestFirst(a, b) > 0;

interface LoginRow {
  entityKey: string;
  entityType: 'LOGIN_HISTORY';
  userId: string;
  timestamp: string;
  status: 'success' | 'failed' | 'blocked';
  deviceType?: string;
  browser?: string;
  os?: string;
  failureReason?: string;
}

interface OrderedSource<Row extends { entityKey: string }> {
  prefix: string;
  pageSize: number;
  filterExpression: string;
  values: Record<string, unknown>;
  names?: Record<string, string>;
  matches(row: Row): boolean;
  toEntry(row: Row): UserTimelineEntryDto;
}

interface SourceRead {
  placed: Placed[];
  /** Set when the source was not read to its end: every row newer than this has been examined. */
  frontier?: Position;
}

/**
 * CORE-10.B01 (DATA-01) — one person's access timeline, newest first: the
 * people audit rows about them, their invitations, their sign-ins and their
 * revoked sessions.
 *
 * The first three have time-ordered sort keys and are read backwards from the
 * cursor. A source that stops before its end (enough entries, or its read
 * budget spent) reports how far it got, and the page ends there so no entry
 * is skipped. Session rows are not time-ordered and are read whole; if that
 * read runs past its budget the page says so in `incomplete`.
 */
export class UserTimeline {
  constructor(private readonly ddb: DynamoDBClientService) {}

  /** `formerUserIds`: ids the person had before a login email change; their audit history stays under them. */
  async page(
    client: DynamoDBDocumentClient,
    tenantId: string,
    userId: string,
    query: UserTimelineQueryDto,
    formerUserIds: string[] = [],
  ): Promise<UserTimelinePageDto> {
    const limit = query.limit ?? TIMELINE_DEFAULT_LIMIT;
    const cursor = decodeCursor(query.cursor);
    const subjectIds = [userId, ...formerUserIds];
    const subjectValues = Object.fromEntries(subjectIds.map((id, i) => [`:userId${i}`, id]));

    const [audit, invitations, signIns, sessions] = await Promise.all([
      this.readOrdered<PeopleAuditEntry>(client, tenantId, cursor, limit, {
        prefix: PEOPLE_AUDIT_PREFIX,
        pageSize: 200,
        filterExpression: `entityType = :entityType AND #subject.#userId IN (${Object.keys(subjectValues).join(', ')})`,
        values: { ':entityType': 'PEOPLE_AUDIT', ...subjectValues },
        names: { '#subject': 'subject', '#userId': 'userId' },
        matches: (row) => row.entityType === 'PEOPLE_AUDIT' && subjectIds.includes(row.subject?.userId ?? ''),
        toEntry: (row) => ({ kind: 'audit', entryId: row.entityKey, occurredAt: row.occurredAt, event: toEvent(row) }),
      }),
      this.readOrdered<UserInvitationRow>(client, tenantId, cursor, limit, {
        prefix: invitationPrefix(userId),
        pageSize: 100,
        filterExpression: 'entityType = :entityType',
        values: { ':entityType': 'USER_INVITATION' },
        matches: (row) => row.entityType === 'USER_INVITATION',
        toEntry: (row) => ({ kind: 'invitation', entryId: row.entityKey, occurredAt: row.sentAt, invitation: invitationDto(row) }),
      }),
      this.readOrdered<LoginRow>(client, tenantId, cursor, limit, {
        prefix: `USER#${userId}#LOGIN#`,
        pageSize: 100,
        filterExpression: 'entityType = :entityType',
        values: { ':entityType': 'LOGIN_HISTORY' },
        matches: (row) => row.entityType === 'LOGIN_HISTORY',
        toEntry: (row) => ({
          kind: 'sign_in',
          entryId: row.entityKey,
          occurredAt: row.timestamp,
          outcome: row.status,
          ...(row.deviceType && { deviceType: row.deviceType }),
          ...(row.browser && { browser: row.browser }),
          ...(row.os && { os: row.os }),
          ...(row.failureReason && { failureReason: row.failureReason }),
        }),
      }),
      this.readRevokedSessions(client, tenantId, userId, cursor),
    ]);

    const ordered = [audit, invitations, signIns];
    const all = [...ordered.flatMap((r) => r.placed), ...sessions.placed].sort((a, b) => newestFirst(a.pos, b.pos));
    const frontiers = ordered.flatMap((r) => (r.frontier ? [r.frontier] : [])).sort(newestFirst);
    const floor = frontiers[0];
    const eligible = floor ? all.filter((p) => !olderThan(p.pos, floor)) : all;
    const items = eligible.slice(0, limit);
    const next = eligible.length > limit ? items[limit - 1].pos : floor;

    const incomplete: UserTimelineSource[] = sessions.complete ? [] : ['sessions_revoked'];
    return {
      items: await this.withNames(client, tenantId, items.map((p) => p.entry)),
      lastEvaluatedKey: next ? encodeKey({ at: next.at, id: next.id }) : undefined,
      hasMore: !!next,
      ...(incomplete.length > 0 && { incomplete }),
    };
  }

  private async readOrdered<Row extends { entityKey: string }>(
    client: DynamoDBDocumentClient,
    tenantId: string,
    cursor: Position | undefined,
    limit: number,
    source: OrderedSource<Row>,
  ): Promise<SourceRead> {
    const positionOf = (entityKey: string): Position => ({ at: entityKey.slice(source.prefix.length).split('#')[0], id: entityKey });
    const upper = `${source.prefix}${cursor ? cursor.at : ''}￿`;
    const placed: Placed[] = [];
    let startKey: Record<string, unknown> | undefined;
    for (let reads = 1; ; reads++) {
      const page = await this.ddb.queryKeyRange<Row>(client, tenantId, source.prefix, upper, {
        filterExpression: source.filterExpression,
        values: source.values,
        names: source.names,
        limit: source.pageSize,
        startKey,
        descending: true,
      });
      for (const row of page.items) {
        const pos = positionOf(row.entityKey);
        if (cursor && !olderThan(pos, cursor)) continue;
        if (source.matches(row)) placed.push({ pos, entry: source.toEntry(row) });
      }
      if (!page.lastEvaluatedKey) return { placed };
      startKey = page.lastEvaluatedKey;
      const frontier = positionOf(String(page.lastEvaluatedKey.entityKey));
      const progressed = !cursor || olderThan(frontier, cursor);
      if (progressed && (placed.length >= limit || reads >= MAX_READS_PER_SOURCE)) return { placed, frontier };
    }
  }

  private async readRevokedSessions(
    client: DynamoDBDocumentClient,
    tenantId: string,
    userId: string,
    cursor: Position | undefined,
  ): Promise<{ placed: Placed[]; complete: boolean }> {
    const groups = new Map<string, { at: string; reason?: string; count: number }>();
    let startKey: Record<string, unknown> | undefined;
    let reads = 0;
    do {
      const page = await this.ddb.query<Session & { revokedReason?: string }>(
        client, tenantId, 'SESSION#', 'userId = :userId AND #status = :revoked',
        { ':userId': userId, ':revoked': 'revoked' }, { '#status': 'status' }, SESSION_PAGE, startKey,
      );
      reads++;
      for (const s of page.items) {
        if (s.userId !== userId || s.status !== 'revoked' || !s.updatedAt) continue;
        const key = `${s.updatedAt}#${s.revokedReason ?? ''}`;
        const group = groups.get(key) ?? { at: s.updatedAt, ...(s.revokedReason && { reason: s.revokedReason }), count: 0 };
        group.count++;
        groups.set(key, group);
      }
      startKey = page.lastEvaluatedKey ? decodeKey(page.lastEvaluatedKey) : undefined;
    } while (startKey && reads < MAX_SESSION_READS);

    const placed: Placed[] = [];
    for (const [key, g] of groups) {
      const pos = { at: g.at, id: `SESSIONS#${key}` };
      if (cursor && !olderThan(pos, cursor)) continue;
      placed.push({
        pos,
        entry: { kind: 'sessions_revoked', entryId: pos.id, occurredAt: g.at, count: g.count, ...(g.reason && { reason: g.reason }) },
      });
    }
    return { placed, complete: !startKey };
  }

  /** Names the people behind audit entries and invitations; an unknown id stays unnamed. */
  private async withNames(client: DynamoDBDocumentClient, tenantId: string, entries: UserTimelineEntryDto[]): Promise<UserTimelineEntryDto[]> {
    const ids = new Set<string>();
    for (const e of entries) {
      if (e.kind === 'audit' && e.event.actor.kind === 'user') ids.add(e.event.actor.userId);
      if (e.kind === 'invitation') ids.add(e.invitation.sentBy);
    }
    if (ids.size === 0) return entries;
    const users = await this.ddb.batchGetItems<User>(client, [...ids].map((id) => ({ tenantId, entityKey: EntityKeyBuilder.user(id) })));
    const names = new Map(users.map((u) => [u.userId, [u.firstName, u.lastName].filter(Boolean).join(' ') || u.displayName || '']));
    return entries.map((e) => {
      if (e.kind === 'audit' && e.event.actor.kind === 'user' && names.get(e.event.actor.userId)) {
        return { ...e, actorName: names.get(e.event.actor.userId) };
      }
      if (e.kind === 'invitation' && names.get(e.invitation.sentBy)) return { ...e, sentByName: names.get(e.invitation.sentBy) };
      return e;
    });
  }
}

function decodeCursor(cursor: string | undefined): Position | undefined {
  const key = decodeKey(cursor, { keys: ['at', 'id'] });
  if (!key) return undefined;
  if (typeof key.at !== 'string' || typeof key.id !== 'string') throw new BadRequestException({ code: 'INVALID_CURSOR', message: 'The cursor is not valid' });
  return { at: key.at, id: key.id };
}
