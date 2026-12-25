import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { queryEveryPage } from '../common/services/query-pages';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { effectiveSchoolRoles, type RoleAssignment } from '../common/entities/role-assignment.entity';
import { resolveFamilyViewerScope, type FamilyViewerScope } from '../common/utils/calendar-audience';
import { assertMayHide } from '../common/utils/calendar-family-marks';
import { CalendarDateKeyBuilder, type CalendarDate } from '../common/entities/calendar-date.entity';
import { StaffKeyBuilder, type Staff } from '../common/entities/staff.entity';
import { CalendarDateService } from '../schools/calendar-date.service';
import { AcademicsSectionUsageReaderService, type LedSection } from '../common/services/academics-section-usage-reader.service';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import type { CalendarEvent } from '../common/entities/calendar-date.entity';
import {
  ADD_KIND_EVENT_TYPE,
  CalendarEventKeys,
  EVENT_KEY_RE,
  changeStamp,
  eventKeysFor,
  familyPlaces,
  toEventItem,
  type AddCalendarEventDto,
  type CalendarAddKind,
  type CalendarDayEventsDto,
  type CalendarEventDetail,
  type CalendarEventItemDto,
  type CalendarEventSeen,
  type CalendarFamilyDayPlacesDto,
  type CalendarFamilyRangePlacesDto,
  type CalendarRangeEventItemDto,
  type CalendarRangeEventsDto,
  type PutCalendarEventDetailDto,
  type ViewerFacts,
} from './calendar-event-detail';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar day: Date.parse rolls 2026-02-30 over to March, so round-trip it. */
const isIsoDay = (d: unknown): d is string =>
  typeof d === 'string' && ISO_DATE_RE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
/** The longest range one read answers: six weeks, a month view with its edges. */
export const MAX_RANGE_DAYS = 42;

type Viewer = { kind: 'staff'; facts: ViewerFacts } | { kind: 'family'; scope: FamilyViewerScope };
const LEADER_ROLES: ReadonlySet<string> = new Set(['Principal', 'VicePrincipal']);

/** Who may add which kind, by role at the school (TenantAdmin counts as a leader at every school). */
const ADD_KINDS_BY_ROLE: Record<string, readonly CalendarAddKind[]> = {
  Principal: ['school', 'club', 'drill', 'deadline', 'staff_meeting'],
  VicePrincipal: ['school', 'club', 'drill', 'deadline', 'staff_meeting'],
  Accountant: ['fees'],
};
const ALL_ADD_KINDS: readonly CalendarAddKind[] = [...new Set(Object.values(ADD_KINDS_BY_ROLE).flat())];
/**
 * #2682 — behind `acadCalendarStaffAdd`. These events are for staff only, and
 * a teacher's are each for one class the teacher leads.
 */
const STAFF_ADD_KINDS_BY_ROLE: Record<string, readonly CalendarAddKind[]> = {
  Teacher: ['academic', 'deadline'],
  Nurse: ['health'],
};

interface Adder {
  /** Kinds added as before: any audience, no class. */
  kinds: Set<CalendarAddKind>;
  /** Kinds the caller has only through STAFF_ADD_KINDS_BY_ROLE. */
  limited: Set<CalendarAddKind>;
  teacher: boolean;
  leader: boolean;
}
const sameEvent = (a: CalendarEvent, b: CalendarEvent) =>
  a.eventType === b.eventType && (a.description ?? '').trim().toLowerCase() === (b.description ?? '').trim().toLowerCase();

@Injectable()
export class CalendarEventDetailService {
  private readonly logger = new Logger(CalendarEventDetailService.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly auditedWrite: AuditedWriteService,
    @Optional() private readonly calendarDates?: CalendarDateService,
    @Optional() private readonly sectionReader?: AcademicsSectionUsageReaderService,
  ) {}

  /**
   * Adds one event to a day without touching the rest of it: the event is
   * appended in one conditional write, so two people adding at once both
   * keep theirs. Kind and audience follow the caller's role at the school.
   */
  async addEvent(schoolId: string, dto: AddCalendarEventDto, context: RequestContext): Promise<CalendarRangeEventItemDto> {
    const client = await this.openAdd(dto.date, context);
    const adder = await this.adder(client, schoolId, context);
    if (!adder.kinds.has(dto.kind) && !adder.limited.has(dto.kind)) {
      throw new ForbiddenException({
        code: 'CALENDAR_EVENT_ADD_NOT_ALLOWED', errorCode: 'CALENDAR_EVENT_ADD_NOT_ALLOWED',
        message: 'You cannot add this kind of event at this school', meta: { kind: dto.kind },
      });
    }
    const section = await this.limitedSection(client, schoolId, dto, adder, context);
    if (!this.calendarDates) throw new ServiceUnavailableException({ code: 'CALENDAR_UNAVAILABLE', errorCode: 'CALENDAR_UNAVAILABLE', message: 'The calendar is not available' });
    let day = await this.calendarDates.ensureDayRow(schoolId, dto.date, context);
    const event: CalendarEvent = {
      eventType: ADD_KIND_EVENT_TYPE[dto.kind],
      description: dto.title,
      isAllDay: dto.isAllDay,
      ...(dto.startTime && { startTime: dto.startTime }),
      ...(dto.endTime && { endTime: dto.endTime }),
      audience: dto.audience === 'staff' ? 'faculty' : 'all',
      ...(dto.familiesSee === false && dto.audience !== 'staff' && { familiesSee: false }),
    };
    await assertMayHide(context, [], [event]);
    const now = new Date().toISOString();
    const dayKey = CalendarDateKeyBuilder.calendarDate(schoolId, dto.date);
    let updated: CalendarDate | undefined;
    // The write holds only if the list is still the one checked for a duplicate,
    // so two adds of one title at once can never share an event key.
    for (let attempt = 0; !updated; attempt++) {
      if ((day.calendarEvents ?? []).some((ev) => sameEvent(ev, event))) {
        throw new ConflictException({
          code: 'CALENDAR_EVENT_DUPLICATE', errorCode: 'CALENDAR_EVENT_DUPLICATE',
          message: 'An event with this title is already on this day', meta: { date: dto.date },
        });
      }
      const size = day.calendarEvents?.length ?? 0;
      try {
        updated = await this.ddb.updateItem<CalendarDate>(
          client, context.tenantId, dayKey,
          'SET calendarEvents = list_append(if_not_exists(calendarEvents, :none), :added), updatedAt = :now, updatedBy = :by',
          { ':none': [], ':added': [event], ':now': now, ':by': context.userId, ':size': size },
          size === 0 ? 'attribute_exists(entityKey) AND (attribute_not_exists(calendarEvents) OR size(calendarEvents) = :size)' : 'attribute_exists(entityKey) AND size(calendarEvents) = :size',
        );
      } catch (err: any) {
        if (err?.name !== 'ConditionalCheckFailedException' || attempt >= 2) {
          if (err?.name === 'ConditionalCheckFailedException') {
            throw new ConflictException({ code: 'CALENDAR_DAY_CHANGED', errorCode: 'CALENDAR_DAY_CHANGED', message: 'The day changed while adding the event; try again' });
          }
          throw err;
        }
        day = (await this.ddb.getItem<CalendarDate>(client, context.tenantId, dayKey)) ?? day;
      }
    }
    const events = updated.calendarEvents ?? [];
    const keys = eventKeysFor(events);
    let index = events.length - 1;
    while (index >= 0 && !sameEvent(events[index], event)) index--;
    const eventKey = keys[index];

    const detail: CalendarEventDetail = {
      tenantId: context.tenantId,
      entityKey: CalendarEventKeys.detail(schoolId, dto.date, eventKey),
      entityType: 'CALENDAREVENTDETAIL',
      schoolId,
      date: dto.date,
      eventKey,
      ...(dto.location && { location: dto.location }),
      kind: dto.kind,
      ...(dto.notes && { notes: dto.notes }),
      ...(section && { sectionId: section.sectionId, className: section.name }),
      addedBy: context.userId,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    await this.ddb.putItem(client, detail);
    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'CALENDAR_DATE',
      targetEntityId: `${schoolId}::${dto.date}::${eventKey}`,
      action: 'create',
      changes: [
        { field: 'event.kind', oldValue: null, newValue: dto.kind },
        { field: 'event.audience', oldValue: null, newValue: event.audience },
        { field: 'event.familiesSee', oldValue: null, newValue: event.familiesSee ?? true },
        { field: 'event.timed', oldValue: null, newValue: !dto.isAllDay },
        { field: 'event.location', oldValue: null, newValue: dto.location ? '[present]' : null },
      ],
    });
    return {
      date: dto.date,
      ...toEventItem(updated, events[index], eventKey, detail, new Map(), new Map(), { userId: context.userId, leader: adder.leader }),
    };
  }

  /**
   * Takes one event off a day: by the person who added it, or a leader at
   * the school. Only that list entry is removed, and only if it is still the
   * same event; its detail row goes with it.
   */
  async removeEvent(schoolId: string, date: string, eventKey: string, context: RequestContext): Promise<void> {
    const client = await this.openAdd(date, context);
    const adder = await this.adder(client, schoolId, context);
    const detailKey = CalendarEventKeys.detail(schoolId, date, eventKey);
    for (let attempt = 0; ; attempt++) {
      const { day, event } = await this.findEvent(client, schoolId, date, eventKey, context);
      const detail = await this.ddb.getItem<CalendarEventDetail>(client, context.tenantId, detailKey);
      if (!detail?.addedBy) {
        throw new ConflictException({ code: 'CALENDAR_EVENT_USE_DAY_EDIT', errorCode: 'CALENDAR_EVENT_USE_DAY_EDIT', message: 'This event was not added here; change it through the day itself' });
      }
      const ownKind = !!detail.kind && (adder.kinds.has(detail.kind) || adder.limited.has(detail.kind));
      if (!adder.leader && (detail.addedBy !== context.userId || !ownKind)) {
        throw new ForbiddenException({ code: 'CALENDAR_EVENT_NOT_YOURS', errorCode: 'CALENDAR_EVENT_NOT_YOURS', message: 'Only the person who added this event, or a school leader, can remove it' });
      }
      const index = eventKeysFor(day.calendarEvents).indexOf(eventKey);
      const at = `calendarEvents[${index}]`;
      const values: Record<string, unknown> = { ':t': event.eventType, ':now': new Date().toISOString(), ':by': context.userId };
      let condition = `${at}.eventType = :t AND `;
      if (event.description === undefined) condition += `attribute_not_exists(${at}.description)`;
      else { condition += `${at}.description = :d`; values[':d'] = event.description; }
      try {
        await this.ddb.updateItem(client, context.tenantId, CalendarDateKeyBuilder.calendarDate(schoolId, date), `REMOVE ${at} SET updatedAt = :now, updatedBy = :by`, values, condition);
      } catch (err: any) {
        if (err?.name !== 'ConditionalCheckFailedException') throw err;
        if (attempt === 0) continue;
        throw new ConflictException({ code: 'CALENDAR_DAY_CHANGED', errorCode: 'CALENDAR_DAY_CHANGED', message: 'The day changed while removing the event; reload and try again' });
      }
      if (detail) await this.ddb.deleteItem(client, context.tenantId, detailKey);
      const seenPrefix = CalendarEventKeys.seen(schoolId, date, eventKey, '');
      const seen = await queryEveryPage<CalendarEventSeen>(this.ddb, client, context.tenantId, seenPrefix, undefined, undefined);
      for (const row of seen) await this.ddb.deleteItem(client, context.tenantId, row.entityKey);
      await this.auditedWrite.emit(context, {
        schoolId,
        targetEntity: 'CALENDAR_DATE',
        targetEntityId: `${schoolId}::${date}::${eventKey}`,
        action: 'delete',
        changes: [{ field: 'event.kind', oldValue: detail?.kind ?? event.eventType, newValue: null }],
      });
      return;
    }
  }

  async listDay(schoolId: string, date: string, context: RequestContext): Promise<CalendarDayEventsDto | CalendarFamilyDayPlacesDto> {
    const client = await this.open(date, context);
    const viewer = await this.viewer(client, schoolId, context);
    const day = await this.ddb.getItem<CalendarDate>(client, context.tenantId, CalendarDateKeyBuilder.calendarDate(schoolId, date));
    const events = day?.calendarEvents ?? [];
    if (viewer.kind === 'family') {
      if (!day || events.length === 0) return { schoolId, date, view: 'family', items: [] };
      const { details } = await this.dayRows(client, schoolId, date, context);
      return { schoolId, date, view: 'family', items: familyPlaces(date, events, details, viewer.scope) };
    }
    if (!day || events.length === 0) return { schoolId, date, items: [] };

    const { details, seen } = await this.dayRows(client, schoolId, date, context);
    const keys = eventKeysFor(events);
    const staffIds = [...new Set(keys.flatMap((k) => details.get(k)?.responsibleStaffIds ?? []))];
    const { users: staffUsers, names, unread } = await this.staffUsers(client, staffIds, context);
    const items = events.map((ev, i) =>
      toEventItem(day, ev, keys[i], details.get(keys[i]), seen.get(keys[i]) ?? new Map(), staffUsers, viewer.facts, unread, names),
    );
    return { schoolId, date, items };
  }

  /**
   * The events of every day from `from` to `to` (both included, at most
   * MAX_RANGE_DAYS), each item as the day read gives it plus its `date`.
   * Two key-range reads, whatever the length: the days, then their detail
   * and seen rows.
   */
  async listRange(
    schoolId: string,
    from: string,
    to: string,
    context: RequestContext,
  ): Promise<CalendarRangeEventsDto | CalendarFamilyRangePlacesDto> {
    const client = await this.open(from, context);
    assertRange(from, to);
    const viewer = await this.viewer(client, schoolId, context);
    const days = (await this.readKeyRange<CalendarDate>(
      client, context.tenantId, CalendarDateKeyBuilder.calendarDate(schoolId, from), CalendarDateKeyBuilder.calendarDate(schoolId, to),
    )).filter((d) => d.entityType === 'CALENDARDATE' && d.date >= from && d.date <= to && (d.calendarEvents?.length ?? 0) > 0)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    if (days.length === 0) {
      return viewer.kind === 'family' ? { schoolId, from, to, view: 'family', items: [] } : { schoolId, from, to, items: [] };
    }
    const rows = await this.readKeyRange<CalendarEventDetail | CalendarEventSeen>(
      client, context.tenantId, CalendarEventKeys.dayPrefix(schoolId, from), `${CalendarEventKeys.dayPrefix(schoolId, to)}\uffff`,
    );
    const byDate = new Map<string, Array<CalendarEventDetail | CalendarEventSeen>>();
    for (const row of rows) {
      if (row.date < from || row.date > to) continue;
      const list = byDate.get(row.date) ?? [];
      list.push(row);
      byDate.set(row.date, list);
    }

    if (viewer.kind === 'family') {
      const items = days.flatMap((day) => familyPlaces(day.date, day.calendarEvents, splitRows(byDate.get(day.date) ?? []).details, viewer.scope));
      return { schoolId, from, to, view: 'family', items };
    }

    const perDay = days.map((day) => ({ day, keys: eventKeysFor(day.calendarEvents), ...splitRows(byDate.get(day.date) ?? []) }));
    const staffIds = [...new Set(perDay.flatMap((d) => d.keys.flatMap((k) => d.details.get(k)?.responsibleStaffIds ?? [])))];
    const { users: staffUsers, names, unread } = await this.staffUsers(client, staffIds, context);
    const items: CalendarRangeEventItemDto[] = perDay.flatMap(({ day, keys, details, seen }) =>
      day.calendarEvents.map((ev, i) => ({
        date: day.date,
        ...toEventItem(day, ev, keys[i], details.get(keys[i]), seen.get(keys[i]) ?? new Map(), staffUsers, viewer.facts, unread, names),
      })),
    );
    return { schoolId, from, to, items };
  }

  async putDetail(
    schoolId: string,
    date: string,
    eventKey: string,
    dto: PutCalendarEventDetailDto,
    context: RequestContext,
  ): Promise<CalendarEventItemDto> {
    const client = await this.open(date, context);
    const viewer = await this.staffViewer(client, schoolId, context);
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
      ...(existing?.kind && { kind: existing.kind }),
      ...(existing?.notes && { notes: existing.notes }),
      ...(existing?.addedBy && { addedBy: existing.addedBy }),
      ...(existing?.sectionId && { sectionId: existing.sectionId, className: existing.className }),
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

    const { seen } = await this.dayRows(client, schoolId, date, context);
    const { users: staffUsers, names, unread } = await this.staffUsers(client, detail.responsibleStaffIds ?? [], context);
    return toEventItem(day, event, eventKey, detail, seen.get(eventKey) ?? new Map(), staffUsers, viewer, unread, names);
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

  private async openAdd(date: string, context: RequestContext): Promise<DynamoDBDocumentClient> {
    if (!(await academicFlagOn('acadCalendarAddEvent', context.tenantId))) {
      throw new NotFoundException({ code: 'CALENDAR_ADD_EVENT_OFF', errorCode: 'CALENDAR_ADD_EVENT_OFF', message: 'Not found' });
    }
    if (!isIsoDay(date)) {
      throw new BadRequestException({ code: 'INVALID_DATE', errorCode: 'INVALID_DATE', message: 'date must be YYYY-MM-DD' });
    }
    return this.ddb.getClient(context.tenantId, context.jwtToken);
  }

  /** The kinds this caller may add at the school, from their live role there. */
  private async adder(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<Adder> {
    if (context.globalRole === 'TenantAdmin') return { kinds: new Set(ALL_ADD_KINDS), limited: new Set(), teacher: false, leader: true };
    const roles = await this.liveRoles(client, schoolId, context);
    const kinds = new Set(roles.flatMap((r) => ADD_KINDS_BY_ROLE[r] ?? []));
    const staffAdd = await academicFlagOn('acadCalendarStaffAdd', context.tenantId);
    const limited = new Set(staffAdd ? roles.flatMap((r) => STAFF_ADD_KINDS_BY_ROLE[r] ?? []).filter((k) => !kinds.has(k)) : []);
    if (kinds.size === 0 && limited.size === 0) {
      throw new ForbiddenException({ code: 'CALENDAR_EVENT_ADD_NOT_ALLOWED', errorCode: 'CALENDAR_EVENT_ADD_NOT_ALLOWED', message: 'You cannot add events at this school' });
    }
    return { kinds, limited, teacher: roles.includes('Teacher'), leader: roles.some((r) => LEADER_ROLES.has(r)) };
  }

  /**
   * The limits on a kind held only as teacher or nurse: staff audience, and
   * for a teacher one open class they are teacher of record of. Returns that
   * class. No other caller may name a class.
   */
  private async limitedSection(
    client: DynamoDBDocumentClient, schoolId: string, dto: AddCalendarEventDto, adder: Adder, context: RequestContext,
  ): Promise<LedSection | undefined> {
    const limited = adder.limited.has(dto.kind);
    const forClass = limited && adder.teacher && (STAFF_ADD_KINDS_BY_ROLE.Teacher.includes(dto.kind));
    if (dto.sectionId && !forClass) {
      throw new BadRequestException({ code: 'CALENDAR_EVENT_CLASS_NOT_TAKEN', errorCode: 'CALENDAR_EVENT_CLASS_NOT_TAKEN', message: 'This event is not for one class' });
    }
    if (!limited) return undefined;
    if (dto.audience !== 'staff') {
      throw new ForbiddenException({ code: 'CALENDAR_EVENT_STAFF_ONLY', errorCode: 'CALENDAR_EVENT_STAFF_ONLY', message: 'You can add this for staff only' });
    }
    if (!forClass) return undefined;
    if (!dto.sectionId) {
      throw new BadRequestException({ code: 'CALENDAR_EVENT_CLASS_REQUIRED', errorCode: 'CALENDAR_EVENT_CLASS_REQUIRED', message: 'Choose one of your classes' });
    }
    const staffId = await this.ownStaffId(client, context);
    let led: LedSection[] | null = [];
    if (staffId) {
      if (!this.sectionReader) led = null;
      else led = await this.sectionReader.openSectionsLedBy(context.tenantId, schoolId, staffId);
    }
    if (!led) throw new ServiceUnavailableException({ code: 'CALENDAR_SCOPE_UNAVAILABLE', errorCode: 'CALENDAR_SCOPE_UNAVAILABLE', message: 'Unable to check your classes; please retry.' });
    const own = led.find((s) => s.sectionId === dto.sectionId);
    if (!own) {
      throw new ForbiddenException({ code: 'CALENDAR_EVENT_NOT_YOUR_CLASS', errorCode: 'CALENDAR_EVENT_NOT_YOUR_CLASS', message: 'You can add events for your own classes only' });
    }
    return own;
  }

  /** The caller's staff id, by their own sign-in. GSI2 is not tenant-keyed, hence the filter. */
  private async ownStaffId(client: DynamoDBDocumentClient, context: RequestContext): Promise<string | undefined> {
    if (!context.email) return undefined;
    const { items } = await this.ddb.queryGSI<Staff>(
      client, 'GSI2', StaffKeyBuilder.emailLookup(context.email), 'STAFF#', 'begins_with',
      'entityType = :entityType AND tenantId = :tenantId', { ':entityType': 'STAFF', ':tenantId': context.tenantId },
    );
    return items.find((s) => !s.archivedAt && (!s.userId || s.userId === context.userId) && StaffReadScopeService.isSelf(s, context))?.staffId;
  }

  private async liveRoles(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<string[]> {
    let row: RoleAssignment | null;
    try {
      row = await this.ddb.getItem<RoleAssignment>(client, context.tenantId, EntityKeyBuilder.roleAssignment(context.userId, schoolId));
    } catch (err: any) {
      this.logger.error(`calendar event viewer lookup failed: ${err?.message ?? err}`);
      throw new ServiceUnavailableException({ code: 'CALENDAR_SCOPE_UNAVAILABLE', errorCode: 'CALENDAR_SCOPE_UNAVAILABLE', message: 'Unable to verify calendar viewer scope; please retry.' });
    }
    const live = row && row.isActive && !(row.expiresAt && new Date(row.expiresAt) <= new Date());
    return live ? effectiveSchoolRoles(row as RoleAssignment) : [];
  }

  private async open(date: string, context: RequestContext): Promise<DynamoDBDocumentClient> {
    if (!(await academicFlagOn('acadCalendarEventDetail', context.tenantId))) {
      throw new NotFoundException({ code: 'CALENDAR_EVENT_DETAIL_OFF', errorCode: 'CALENDAR_EVENT_DETAIL_OFF', message: 'Not found' });
    }
    if (!isIsoDay(date)) {
      throw new BadRequestException({ code: 'INVALID_DATE', errorCode: 'INVALID_DATE', message: 'date must be YYYY-MM-DD' });
    }
    return this.ddb.getClient(context.tenantId, context.jwtToken);
  }

  /** Staff only; a missing, inactive or expired role row is refused like a family viewer. */
  private async staffViewer(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<ViewerFacts> {
    const viewer = await this.viewer(client, schoolId, context);
    if (viewer.kind !== 'staff') throw staffOnly();
    return viewer.facts;
  }

  /**
   * Staff (any live non-family role) get the staff answer; a live Parent or
   * Student role alone gets the family answer. A missing, inactive or expired
   * role row is refused: nothing here is for someone with no live role.
   */
  private async viewer(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<Viewer> {
    if (context.globalRole === 'TenantAdmin') return { kind: 'staff', facts: { userId: context.userId, leader: true } };
    const roles = await this.liveRoles(client, schoolId, context);
    if (roles.length === 0) throw staffOnly();
    const family = resolveFamilyViewerScope(roles as Parameters<typeof resolveFamilyViewerScope>[0]);
    if (family) return { kind: 'family', scope: family };
    return { kind: 'staff', facts: { userId: context.userId, leader: roles.some((r) => LEADER_ROLES.has(r)) } };
  }

  /** Every row from `from` to `to` (sort keys, both included), page by page. */
  private async readKeyRange<T>(client: DynamoDBDocumentClient, tenantId: string, from: string, to: string): Promise<T[]> {
    const out: T[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.ddb.queryKeyRange<T>(client, tenantId, from, to, { startKey });
      out.push(...page.items);
      startKey = page.lastEvaluatedKey;
    } while (startKey);
    return out;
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
    return splitRows(rows);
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
  ): Promise<{ users: Map<string, string>; names: Map<string, string>; unread: Set<string> }> {
    const users = new Map<string, string>();
    const names = new Map<string, string>();
    if (staffIds.length === 0) return { users, names, unread: new Set() };
    const { staff, unread } = await this.loadStaff(client, staffIds, context);
    for (const s of staff) {
      if (s.userId) users.set(s.staffId, s.userId);
      const name = [s.firstName, s.lastSurname].filter(Boolean).join(' ').trim();
      if (name) names.set(s.staffId, name);
    }
    return { users, names, unread };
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

function staffOnly(): ForbiddenException {
  return new ForbiddenException({ code: 'CALENDAR_EVENT_DETAIL_STAFF_ONLY', errorCode: 'CALENDAR_EVENT_DETAIL_STAFF_ONLY', message: 'Event details are for school staff' });
}

function splitRows(rows: ReadonlyArray<CalendarEventDetail | CalendarEventSeen>) {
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

/** `to` is a real date on or after `from`, at most MAX_RANGE_DAYS days in all. */
export function assertRange(from: string, to: string): void {
  const valid = isIsoDay(to);
  const days = valid ? Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1 : 0;
  if (!valid || days < 1 || days > MAX_RANGE_DAYS) {
    throw new BadRequestException({
      code: 'CALENDAR_RANGE_INVALID', errorCode: 'CALENDAR_RANGE_INVALID',
      message: `from and to must be YYYY-MM-DD, to on or after from, at most ${MAX_RANGE_DAYS} days`,
      meta: { maxDays: MAX_RANGE_DAYS },
    });
  }
}
