import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { queryEveryPage } from '../common/services/query-pages';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { effectiveSchoolRoles, type RoleAssignment } from '../common/entities/role-assignment.entity';
import { CalendarDateKeyBuilder, type CalendarDate } from '../common/entities/calendar-date.entity';
import { StaffKeyBuilder, type Staff } from '../common/entities/staff.entity';
import {
  CalendarEventKeys,
  EVENT_KEY_RE,
  changeStamp,
  eventKeysFor,
  toEventItem,
  type CalendarDayEventsDto,
  type CalendarEventDetail,
  type CalendarEventItemDto,
  type CalendarEventSeen,
  type PutCalendarEventDetailDto,
  type ViewerFacts,
} from './calendar-event-detail';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LEADER_ROLES: ReadonlySet<string> = new Set(['Principal', 'VicePrincipal']);
const FAMILY_ROLES: ReadonlySet<string> = new Set(['Parent', 'Student']);

@Injectable()
export class CalendarEventDetailService {
  private readonly logger = new Logger(CalendarEventDetailService.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly auditedWrite: AuditedWriteService,
  ) {}

  async listDay(schoolId: string, date: string, context: RequestContext): Promise<CalendarDayEventsDto> {
    const client = await this.open(date, context);
    const viewer = await this.staffViewer(client, schoolId, context);
    const day = await this.ddb.getItem<CalendarDate>(client, context.tenantId, CalendarDateKeyBuilder.calendarDate(schoolId, date));
    const events = day?.calendarEvents ?? [];
    if (!day || events.length === 0) return { schoolId, date, items: [] };

    const { details, seen } = await this.dayRows(client, schoolId, date, context);
    const keys = eventKeysFor(events);
    const staffIds = [...new Set(keys.flatMap((k) => details.get(k)?.responsibleStaffIds ?? []))];
    const { users: staffUsers, unread } = await this.staffUsers(client, staffIds, context);
    const items = events.map((ev, i) =>
      toEventItem(day, ev, keys[i], details.get(keys[i]), seen.get(keys[i]) ?? new Map(), staffUsers, viewer, unread),
    );
    return { schoolId, date, items };
  }

  async putDetail(
    schoolId: string,
    date: string,
    eventKey: string,
    dto: PutCalendarEventDetailDto,
    context: RequestContext,
  ): Promise<CalendarEventItemDto> {
    const client = await this.open(date, context);
    const { day, event } = await this.findEvent(client, schoolId, date, eventKey, context);
    const staffIds = dto.responsibleStaffIds ? [...new Set(dto.responsibleStaffIds)] : undefined;
    if (staffIds?.length) await this.assertSchoolStaff(client, schoolId, staffIds, context);

    const key = CalendarEventKeys.detail(schoolId, date, eventKey);
    const existing = await this.ddb.getItem<CalendarEventDetail>(client, context.tenantId, key);
    const now = new Date().toISOString();
    const detail: CalendarEventDetail = {
      tenantId: context.tenantId,
      entityKey: key,
      entityType: 'CALENDAREVENTDETAIL',
      schoolId,
      date,
      eventKey,
      ...(dto.location && { location: dto.location }),
      ...(staffIds?.length && { responsibleStaffIds: staffIds }),
      ...(dto.expectedHeadcount !== undefined && { expectedHeadcount: dto.expectedHeadcount }),
      createdAt: existing?.createdAt ?? now,
      createdBy: existing?.createdBy ?? context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: (existing?.version ?? 0) + 1,
    };
    await this.ddb.putItem(client, detail);

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'CALENDAR_DATE',
      targetEntityId: `${schoolId}::${date}::${eventKey}`,
      action: existing ? 'update' : 'create',
      changes: [
        { field: 'eventDetail.location', oldValue: existing?.location ?? null, newValue: detail.location ?? null },
        { field: 'eventDetail.responsibleStaffCount', oldValue: existing?.responsibleStaffIds?.length ?? 0, newValue: detail.responsibleStaffIds?.length ?? 0 },
        { field: 'eventDetail.expectedHeadcount', oldValue: existing?.expectedHeadcount ?? null, newValue: detail.expectedHeadcount ?? null },
      ],
    });

    const viewer = await this.staffViewer(client, schoolId, context);
    const { seen } = await this.dayRows(client, schoolId, date, context);
    const { users: staffUsers, unread } = await this.staffUsers(client, detail.responsibleStaffIds ?? [], context);
    return toEventItem(day, event, eventKey, detail, seen.get(eventKey) ?? new Map(), staffUsers, viewer, unread);
  }

  async markSeen(
    schoolId: string,
    date: string,
    eventKey: string,
    context: RequestContext,
  ): Promise<{ eventKey: string; changeStamp: string; seenAt: string }> {
    const client = await this.open(date, context);
    await this.staffViewer(client, schoolId, context);
    const { event } = await this.findEvent(client, schoolId, date, eventKey, context);
    const detail = await this.ddb.getItem<CalendarEventDetail>(client, context.tenantId, CalendarEventKeys.detail(schoolId, date, eventKey));
    const stamp = changeStamp(event, detail);
    const seenAt = new Date().toISOString();
    const row: CalendarEventSeen = {
      tenantId: context.tenantId,
      entityKey: CalendarEventKeys.seen(schoolId, date, eventKey, context.userId),
      entityType: 'CALENDAREVENTSEEN',
      schoolId,
      date,
      eventKey,
      userId: context.userId,
      seenStamp: stamp,
      seenAt,
    };
    await this.ddb.putItem(client, row);
    return { eventKey, changeStamp: stamp, seenAt };
  }

  private async open(date: string, context: RequestContext): Promise<DynamoDBDocumentClient> {
    if (!(await academicFlagOn('acadCalendarEventDetail', context.tenantId))) {
      throw new NotFoundException({ code: 'CALENDAR_EVENT_DETAIL_OFF', errorCode: 'CALENDAR_EVENT_DETAIL_OFF', message: 'Not found' });
    }
    if (!ISO_DATE_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
      throw new BadRequestException({ code: 'INVALID_DATE', errorCode: 'INVALID_DATE', message: 'date must be YYYY-MM-DD' });
    }
    return this.ddb.getClient(context.tenantId, context.jwtToken);
  }

  /** Staff only; a missing, inactive or expired role row is refused like a family viewer. */
  private async staffViewer(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<ViewerFacts> {
    if (context.globalRole === 'TenantAdmin') return { userId: context.userId, leader: true };
    let row: RoleAssignment | null;
    try {
      row = await this.ddb.getItem<RoleAssignment>(client, context.tenantId, EntityKeyBuilder.roleAssignment(context.userId, schoolId));
    } catch (err: any) {
      this.logger.error(`calendar event viewer lookup failed: ${err?.message ?? err}`);
      throw new ServiceUnavailableException({ code: 'CALENDAR_SCOPE_UNAVAILABLE', errorCode: 'CALENDAR_SCOPE_UNAVAILABLE', message: 'Unable to verify calendar viewer scope; please retry.' });
    }
    const live = row && row.isActive && !(row.expiresAt && new Date(row.expiresAt) <= new Date());
    const roles: string[] = live ? effectiveSchoolRoles(row as RoleAssignment) : [];
    if (!roles.some((r) => !FAMILY_ROLES.has(r))) {
      throw new ForbiddenException({ code: 'CALENDAR_EVENT_DETAIL_STAFF_ONLY', errorCode: 'CALENDAR_EVENT_DETAIL_STAFF_ONLY', message: 'Event details are for school staff' });
    }
    return { userId: context.userId, leader: roles.some((r) => LEADER_ROLES.has(r)) };
  }

  private async findEvent(client: DynamoDBDocumentClient, schoolId: string, date: string, eventKey: string, context: RequestContext) {
    const notFound = () => new NotFoundException({ code: 'CALENDAR_EVENT_NOT_FOUND', errorCode: 'CALENDAR_EVENT_NOT_FOUND', message: 'No event with this key on this day', meta: { date, eventKey } });
    if (!EVENT_KEY_RE.test(eventKey)) throw notFound();
    const day = await this.ddb.getItem<CalendarDate>(client, context.tenantId, CalendarDateKeyBuilder.calendarDate(schoolId, date));
    const events = day?.calendarEvents ?? [];
    const index = eventKeysFor(events).indexOf(eventKey);
    if (!day || index < 0) throw notFound();
    return { day, event: events[index] };
  }

  private async dayRows(client: DynamoDBDocumentClient, schoolId: string, date: string, context: RequestContext) {
    const rows = await queryEveryPage<CalendarEventDetail | CalendarEventSeen>(
      this.ddb, client, context.tenantId, CalendarEventKeys.dayPrefix(schoolId, date), undefined, undefined,
    );
    const details = new Map<string, CalendarEventDetail>();
    const seen = new Map<string, Map<string, string>>();
    for (const row of rows) {
      if (row.entityType === 'CALENDAREVENTDETAIL') {
        details.set(row.eventKey, row);
      } else if (row.entityType === 'CALENDAREVENTSEEN') {
        const byUser = seen.get(row.eventKey) ?? new Map<string, string>();
        byUser.set(row.userId, row.seenStamp);
        seen.set(row.eventKey, byUser);
      }
    }
    return { details, seen };
  }

  /** Staff rows by id. `unread` holds ids whose row could not be read even after retries. */
  private async loadStaff(
    client: DynamoDBDocumentClient,
    staffIds: string[],
    context: RequestContext,
  ): Promise<{ staff: Staff[]; unread: Set<string> }> {
    const keys = staffIds.map((id) => ({ tenantId: context.tenantId, entityKey: StaffKeyBuilder.staff(id) }));
    const { items, unread } = await this.ddb.batchGetItemsReportingUnread<Staff>(client, keys);
    const byKey = new Map(staffIds.map((id) => [StaffKeyBuilder.staff(id), id]));
    const unreadIds = new Set(unread.map((k) => byKey.get(k.entityKey)).filter((id): id is string => !!id));
    if (unreadIds.size) this.logger.warn(`staff rows left unread after retries: ${unreadIds.size}`);
    return { staff: items.filter((s) => s.entityType === 'STAFF'), unread: unreadIds };
  }

  private async staffUsers(
    client: DynamoDBDocumentClient,
    staffIds: string[],
    context: RequestContext,
  ): Promise<{ users: Map<string, string>; unread: Set<string> }> {
    const users = new Map<string, string>();
    if (staffIds.length === 0) return { users, unread: new Set() };
    const { staff, unread } = await this.loadStaff(client, staffIds, context);
    for (const s of staff) {
      if (s.userId) users.set(s.staffId, s.userId);
    }
    return { users, unread };
  }

  private async assertSchoolStaff(client: DynamoDBDocumentClient, schoolId: string, staffIds: string[], context: RequestContext): Promise<void> {
    const { staff: found, unread } = await this.loadStaff(client, staffIds, context);
    if (unread.size) {
      throw new ServiceUnavailableException({ code: 'STAFF_READ_INCOMPLETE', errorCode: 'STAFF_READ_INCOMPLETE', message: 'Some staff records could not be read just now. Try again.' });
    }
    const atSchool = new Set(
      found
        .filter((s) => !s.archivedAt && (s.primarySchoolId === schoolId || s.schoolAssignments?.some((a) => a.schoolId === schoolId)))
        .map((s) => s.staffId),
    );
    const missing = staffIds.filter((id) => !atSchool.has(id));
    if (missing.length) {
      throw new BadRequestException({ code: 'STAFF_NOT_FOUND', errorCode: 'STAFF_NOT_FOUND', message: 'Some staff are not on this school\'s staff', meta: { staffIds: missing } });
    }
  }
}
