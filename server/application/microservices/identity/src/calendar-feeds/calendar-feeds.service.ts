/**
 * R4B-9 — a read-only school calendar feed (ICS) per user and school.
 *
 * The secret is 32 random bytes (base64url, 43 characters) shown once; only its
 * SHA-256 is stored, in a global lookup partition (`CALFEED` / `TOKEN#{hash}`)
 * written and read with the function's own role, because the feed request
 * carries no JWT. A per-user index row in the tenant partition
 * (`USER#{uid}#CALFEED#{schoolId}`) lists and rotates the feeds. The role has
 * no DeleteItem, so revoking sets `revokedAt`.
 *
 * Every feed request re-checks the user, their role at the school and the
 * school itself; a failure of any of them is indistinguishable from an unknown
 * token (404). The feed carries school-level dates only: no student data and
 * no staff names.
 */
import { createHash, randomBytes } from 'crypto';
import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { CalendarFeedListItemDto, CalendarFeedCreatedDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { User } from '../common/entities/user.entity';
import { effectiveSchoolRoles, type RoleAssignment } from '../common/entities/role-assignment.entity';
import { STRICTEST_FAMILY_SCOPE, filterCalendarEventsForFamily, isStaffOnlyBlockEventType, resolveFamilyViewerScope, type FamilyViewerScope } from '../common/utils/calendar-audience';
import type { School } from '../common/entities/school.entity';
import type { CalendarDate } from '../common/entities/calendar-date.entity';
import type { CalendarBlock } from '../common/entities/calendar-block.entity';
import type { GradingPeriod, Holiday } from '../common/entities/academic-year.entity';
import { buildCalendar, type IcsEvent } from './ics';

export const CALFEED_PARTITION = 'CALFEED';
export const FEED_SEGMENT = /^[A-Za-z0-9_-]{43}\.ics$/;
const PAST_DAYS = 30;
const FUTURE_DAYS = 365;
const MAX_PAGES = 20;
const RETIRED_SCHOOL_STATUSES = new Set(['archived', 'closed']);
const BLOCKED_USER_STATUSES = new Set(['inactive', 'suspended']);

export interface CalendarFeedTokenRow {
  tenantId: typeof CALFEED_PARTITION;
  entityKey: string;
  entityType: 'CALENDAR_FEED_TOKEN';
  feedTenantId: string;
  schoolId: string;
  userId: string;
  createdAt: string;
  revokedAt?: string;
}

export interface CalendarFeedIndexRow {
  tenantId: string;
  entityKey: string;
  entityType: 'CALENDAR_FEED';
  userId: string;
  schoolId: string;
  tokenHash: string;
  createdAt: string;
  lastRotatedAt?: string;
  revokedAt?: string;
}

export const hashToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');
const tokenKey = (hash: string) => `TOKEN#${hash}`;
const indexPrefix = (userId: string) => `USER#${userId}#CALFEED#`;
const indexKey = (userId: string, schoolId: string) => `${indexPrefix(userId)}${schoolId}`;

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const day = (value: unknown): string | undefined => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : undefined);

@Injectable()
export class CalendarFeedsService {
  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async list(context: RequestContext): Promise<CalendarFeedListItemDto[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await this.queryPrefix<CalendarFeedIndexRow>(client, context.tenantId, indexPrefix(context.userId));
    return rows
      .filter((r) => r.entityType === 'CALENDAR_FEED' && !r.revokedAt)
      .map((r) => ({ schoolId: r.schoolId, createdAt: r.createdAt, lastRotatedAt: r.lastRotatedAt ?? null }));
  }

  /** Creates the caller's feed for the school, or rotates it: the old address stops working. The token is returned only here. */
  async createOrRotate(schoolId: string, context: RequestContext): Promise<CalendarFeedCreatedDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.assertMember(client, schoolId, context);
    const school = await this.dynamoDBClient.getItem<School>(client, context.tenantId, EntityKeyBuilder.school(schoolId));
    if (!school || RETIRED_SCHOOL_STATUSES.has(String(school.status))) {
      throw new NotFoundException({ code: 'SCHOOL_NOT_FOUND', message: 'That school does not exist or is archived.' });
    }
    const existing = await this.dynamoDBClient.getItem<CalendarFeedIndexRow>(client, context.tenantId, indexKey(context.userId, schoolId), true);
    const now = new Date().toISOString();
    if (existing && !existing.revokedAt) await this.revokeToken(existing.tokenHash, now);

    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const tokenRow: CalendarFeedTokenRow = {
      tenantId: CALFEED_PARTITION,
      entityKey: tokenKey(tokenHash),
      entityType: 'CALENDAR_FEED_TOKEN',
      feedTenantId: context.tenantId,
      schoolId,
      userId: context.userId,
      createdAt: now,
    };
    await this.dynamoDBClient.putItem(this.dynamoDBClient.getSystemClient(), tokenRow, 'attribute_not_exists(entityKey)');
    const rotating = !!existing && !existing.revokedAt;
    const indexRow: CalendarFeedIndexRow = {
      tenantId: context.tenantId,
      entityKey: indexKey(context.userId, schoolId),
      entityType: 'CALENDAR_FEED',
      userId: context.userId,
      schoolId,
      tokenHash,
      createdAt: rotating ? existing.createdAt : now,
      ...(rotating && { lastRotatedAt: now }),
    };
    await this.dynamoDBClient.putItem(client, indexRow);
    return { feedUrl: `/calendar-feeds/${token}.ics`, token };
  }

  async revoke(schoolId: string, context: RequestContext): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.dynamoDBClient.getItem<CalendarFeedIndexRow>(client, context.tenantId, indexKey(context.userId, schoolId), true);
    if (!existing || existing.revokedAt) return;
    const now = new Date().toISOString();
    await this.revokeToken(existing.tokenHash, now);
    await this.dynamoDBClient.updateItem(client, context.tenantId, existing.entityKey, 'SET revokedAt = :now', { ':now': now });
  }

  /**
   * The feed for a `{token}.ics` path segment, or `null` for anything that must
   * read as not found: a malformed or unknown token, a revoked one, a user who
   * no longer holds a role at the school (or is no longer TenantAdmin), a
   * blocked user, or a missing or archived school.
   */
  async render(segment: string, now: Date = new Date()): Promise<string | null> {
    if (!FEED_SEGMENT.test(segment)) return null;
    const system = this.dynamoDBClient.getSystemClient();
    const feed = await this.dynamoDBClient.getItem<CalendarFeedTokenRow>(system, CALFEED_PARTITION, tokenKey(hashToken(segment.slice(0, -4))));
    if (!feed || feed.revokedAt || !feed.feedTenantId || !feed.userId || !feed.schoolId) return null;
    const { feedTenantId: tenantId, userId, schoolId } = feed;

    const [user, assignment, school] = await Promise.all([
      this.dynamoDBClient.getItem<User>(system, tenantId, EntityKeyBuilder.user(userId)),
      this.dynamoDBClient.getItem<RoleAssignment>(system, tenantId, EntityKeyBuilder.roleAssignment(userId, schoolId)),
      this.dynamoDBClient.getItem<School>(system, tenantId, EntityKeyBuilder.school(schoolId)),
    ]);
    if (!user || BLOCKED_USER_STATUSES.has(String(user.status))) return null;
    if (user.globalRole !== 'TenantAdmin' && !CalendarFeedsService.activeAssignment(assignment, now)) return null;
    if (!school || RETIRED_SCHOOL_STATUSES.has(String(school.status)) || (school as { archivedAt?: string }).archivedAt) return null;

    const today = now.toISOString().slice(0, 10); // allow-utc-today: a feed window of weeks either side; a 5:45 h edge moves nothing a subscriber sees
    // A parent's or student's feed shows what their calendar reads show.
    const family = user.globalRole === 'TenantAdmin'
      ? null
      : !assignment
        ? STRICTEST_FAMILY_SCOPE
        : resolveFamilyViewerScope(effectiveSchoolRoles(assignment) as Parameters<typeof resolveFamilyViewerScope>[0]);
    const events = await this.events(system, tenantId, schoolId, addDays(today, -PAST_DAYS), addDays(today, FUTURE_DAYS), family);
    return buildCalendar(school.name || 'School calendar', events, now);
  }

  static activeAssignment(assignment: RoleAssignment | null, now: Date): boolean {
    return !!assignment && assignment.isActive !== false && (!assignment.expiresAt || new Date(assignment.expiresAt) > now);
  }

  /** The school's dates in [from, to]: terms, exam windows, blocks, holidays and named calendar days. */
  async events(client: DynamoDBDocumentClient, tenantId: string, schoolId: string, from: string, to: string, family: FamilyViewerScope | null = null): Promise<IcsEvent[]> {
    const overlaps = (start?: string, end?: string) => !!start && !!end && start <= to && end >= from;
    const [yearRows, blocks, dates] = await Promise.all([
      this.queryPrefix<Record<string, unknown>>(client, tenantId, `SCHOOL#${schoolId}#YEAR#`),
      this.queryPrefix<CalendarBlock>(client, tenantId, `SCHOOL#${schoolId}#BLOCK#`),
      this.queryRange<CalendarDate>(client, tenantId, `SCHOOL#${schoolId}#DATE#${from}`, `SCHOOL#${schoolId}#DATE#${to}`),
    ]);
    const events: IcsEvent[] = [];
    for (const row of yearRows) {
      if (row.entityType === 'TERM') {
        const t = row as unknown as GradingPeriod;
        if (t.isActive === false || t.deletedAt) continue;
        const [start, end] = [day(t.startDate), day(t.endDate)];
        if (start && end && overlaps(start, end)) events.push({ uid: `term-${t.termId}@edforge`, summary: t.name, startDate: start, endDate: end, categories: 'Term' });
        const [examStart, examEnd] = [day(t.examStartDate), day(t.examEndDate) ?? day(t.examStartDate)];
        if (examStart && examEnd && overlaps(examStart, examEnd)) {
          events.push({ uid: `exam-window-${t.termId}@edforge`, summary: `Exams: ${t.name}`, startDate: examStart, endDate: examEnd, categories: 'Exams' });
        }
      }
    }
    for (const b of blocks) {
      const [start, end] = [day(b.startDate), day(b.endDate)];
      if (b.entityType !== 'CALENDARBLOCK' || !start || !end || !overlaps(start, end)) continue;
      if (family && isStaffOnlyBlockEventType(b.childEventType)) continue;
      events.push({ uid: `block-${b.blockId}@edforge`, summary: b.blockName, startDate: start, endDate: end, categories: b.blockDescriptor === 'exam_block' ? 'Exams' : 'Holiday' });
    }
    const namedDates = new Set<string>();
    // A holiday row of the same name must not bring back an event hidden from families.
    const hiddenNames = new Set<string>();
    const nameKey = (date: string, name: string) => `${date}#${name.trim().toLowerCase()}`;
    for (const d of dates) {
      const date = day(d.date);
      if (d.entityType !== 'CALENDARDATE' || !date) continue;
      if (family) {
        for (const e of d.calendarEvents ?? []) if (e.familiesSee === false && e.description) hiddenNames.add(nameKey(date, e.description));
      }
      if (d.blockId) continue;
      const visible = family ? filterCalendarEventsForFamily(d.calendarEvents ?? [], family) : (d.calendarEvents ?? []);
      const shown = visible.filter((e) => e.eventType !== 'instructional_day' && !(e.eventType === 'exam_window' && e.sourceTermId));
      if (!shown.length && !d.isHoliday) continue;
      const names = shown.length ? shown.map((e) => e.description?.trim() || humanize(e.eventType)) : ['Holiday'];
      [...new Set(names)].forEach((summary, i) => {
        events.push({ uid: `date-${schoolId}-${date}-${i}@edforge`, summary, startDate: date, endDate: date, categories: d.isHoliday ? 'Holiday' : 'School event' });
      });
      namedDates.add(date);
    }
    for (const row of yearRows) {
      if (row.entityType !== 'HOLIDAY') continue;
      const h = row as unknown as Holiday;
      const [start, end] = [day(h.date), day(h.endDate) ?? day(h.date)];
      if (!start || !end || !overlaps(start, end) || namedDates.has(start) || hiddenNames.has(nameKey(start, h.name))) continue;
      events.push({ uid: `holiday-${h.holidayId}@edforge`, summary: h.name, startDate: start, endDate: end, categories: 'Holiday' });
    }
    return events.sort((a, b) => a.startDate.localeCompare(b.startDate) || a.uid.localeCompare(b.uid));
  }

  private async assertMember(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<void> {
    if (context.globalRole === 'TenantAdmin') return;
    const assignment = await this.dynamoDBClient.getItem<RoleAssignment>(client, context.tenantId, EntityKeyBuilder.roleAssignment(context.userId, schoolId));
    if (!CalendarFeedsService.activeAssignment(assignment, new Date())) {
      throw new ForbiddenException({ code: 'CALENDAR_FEED_FORBIDDEN', message: 'You need a role at this school to subscribe to its calendar.' });
    }
  }

  private async revokeToken(tokenHash: string, at: string): Promise<void> {
    await this.dynamoDBClient
      .updateItem(this.dynamoDBClient.getSystemClient(), CALFEED_PARTITION, tokenKey(tokenHash), 'SET revokedAt = :at', { ':at': at }, 'attribute_exists(entityKey)')
      .catch((err: { name?: string }) => {
        if (err?.name !== 'ConditionalCheckFailedException') throw err;
      });
  }

  private async queryPrefix<T>(client: DynamoDBDocumentClient, tenantId: string, prefix: string): Promise<T[]> {
    const items: T[] = [];
    let startKey: Record<string, unknown> | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.dynamoDBClient.query<T>(client, tenantId, prefix, undefined, undefined, undefined, undefined, startKey);
      items.push(...r.items);
      startKey = r.lastEvaluatedKey ? JSON.parse(Buffer.from(r.lastEvaluatedKey, 'base64').toString('utf8')) : undefined;
      if (!startKey) return items;
    }
    throw new Error(`calendar feed read of ${prefix.split('#')[0]} rows unfinished after ${MAX_PAGES} pages`);
  }

  private async queryRange<T>(client: DynamoDBDocumentClient, tenantId: string, fromKey: string, toKey: string): Promise<T[]> {
    const items: T[] = [];
    let startKey: Record<string, unknown> | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.dynamoDBClient.queryKeyRange<T>(client, tenantId, fromKey, toKey, { startKey });
      items.push(...r.items);
      startKey = r.lastEvaluatedKey;
      if (!startKey) return items;
    }
    throw new Error(`calendar feed read of calendar dates unfinished after ${MAX_PAGES} pages`);
  }
}

function humanize(eventType: string): string {
  const text = eventType.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
