import { BadRequestException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  ARCHETYPE_SCHOOL_DAYS,
  getArchetypeDefaults,
  type SchoolCalendarBlock,
  type SchoolCalendarDay,
  type SchoolCalendarExam,
  type SchoolCalendarFeeDue,
  type SchoolCalendarLeaveDay,
  type SchoolCalendarResponseDto,
  type SchoolCalendarSystem,
  type SchoolCalendarTerm,
  type SchoolCalendarUpcomingItem,
  type SchoolCalendarUpcomingResponseDto,
  gregorianToBs,
} from '@aibrains/shared-types';
import { localIsoDate } from '@app/common-utils';
import { IdentityClientService, type AcademicYearResponse, type CalendarDateResponse } from './identity-client.service';
import { TenantMetadataReaderService } from './tenant-metadata-reader.service';
import { DynamoDBClientService } from './dynamodb-client.service';
import { resolveArchetypeOrDegrade } from './resolve-archetype';
import { addDaysUTC, calendarMonthWindow, classifyDays, feeDueDates, leaveDays, monthsOf, termFeeDueDates, type FeeScheduleRow } from '../school-calendar';
import type { RequestContext } from '../entities/base.entity';

const FALLBACK_SCHOOL_WEEK = [1, 2, 3, 4, 5];
/** One identity read covers at most this many days; a year is ≤ 366. */
const CALENDAR_READ_DAYS = 370;
const CALENDAR_READ_LIMIT = 400;
const MAX_RANGE_DAYS = 732;
/** `calendarDates` and `approvedLeave` carry at most three months: whole months around one view. */
const MAX_PARTS_DAYS = 93;
const CALENDAR_DATES_PART_LIMIT = 400;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const LAYER_MAX_PAGES = 20;
const LEADER_ROLES = new Set(['Principal', 'VicePrincipal']);
const NON_STAFF_ROLES = new Set(['Parent', 'Student']);
const financeTable = () => process.env.FINANCE_TABLE_NAME || 'edforge-finance-basic';

export interface SchoolCalendarQuery {
  academicYearId?: string;
  calendarMonth?: string;
  from?: string;
  to?: string;
  includeBlocks?: boolean;
  includeTerms?: boolean;
  includeExams?: boolean;
  includeFees?: boolean;
  includeLeave?: boolean;
  includeCalendarDates?: boolean;
  includeApprovedLeave?: boolean;
  includeGradingPeriods?: boolean;
  /** The dates of `calendarDates` and `approvedLeave`, apart from the window of `days`. */
  partsFrom?: string;
  partsTo?: string;
}

type Layer<T> = T[] | null | undefined;

/**
 * ACAD-7.B01 (#1247.3, #1250.1; ADR-04) — one school calendar for every
 * reader: the stored academic year, the school's CalendarDate rows (identity,
 * over HTTP, so no cross-service table grant), its school week and its
 * calendar system (the archetype's: Bikram Sambat months for PABSON, with
 * Gregorian for GENERIC). "Instructional" here is the calendar's fact; whether
 * a classroom was expected to register or did is the caller's.
 */
@Injectable()
export class SchoolCalendarService {
  private readonly logger = new Logger(SchoolCalendarService.name);

  constructor(
    private readonly identityClient: IdentityClientService,
    private readonly tenantMetadataReader: TenantMetadataReaderService,
    @Optional() private readonly dynamoDBClient?: DynamoDBClientService,
  ) {}

  async calendarSystem(tenantId: string): Promise<SchoolCalendarSystem> {
    const archetype = await resolveArchetypeOrDegrade(this.tenantMetadataReader, tenantId, this.logger, 'school calendar falls back to Gregorian months');
    if (!archetype) return 'gregorian';
    try {
      return getArchetypeDefaults(archetype).calendarSystem === 'bikram_sambat' ? 'bikram_sambat' : 'gregorian';
    } catch {
      return 'gregorian';
    }
  }

  async schoolWeek(schoolId: string, tenantId: string, context: RequestContext): Promise<number[]> {
    const config = await this.identityClient.getSchoolConfiguration(schoolId, this.identityCtx(context)).catch(() => null);
    const days: number[] = (config?.schoolDays ?? []).filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6);
    if (days.length) return [...new Set(days)].sort((a, b) => a - b);
    const archetype = await resolveArchetypeOrDegrade(this.tenantMetadataReader, tenantId, this.logger, 'school week falls back to Monday–Friday');
    return [...(ARCHETYPE_SCHOOL_DAYS[archetype as keyof typeof ARCHETYPE_SCHOOL_DAYS] ?? FALLBACK_SCHOOL_WEEK)];
  }

  async academicYear(schoolId: string, academicYearId: string | undefined, context: RequestContext): Promise<AcademicYearResponse> {
    const ctx = this.identityCtx(context);
    const year = academicYearId
      ? await this.identityClient.getAcademicYear(schoolId, academicYearId, ctx)
      : await this.identityClient.getCurrentAcademicYear(schoolId, ctx);
    if (!year) {
      throw new NotFoundException(academicYearId
        ? { code: 'ACADEMIC_YEAR_NOT_FOUND', message: 'That academic year does not exist for this school.', meta: { academicYearId } }
        : { code: 'NO_CURRENT_AY', message: 'No academic year is marked as current for this school.', meta: {} });
    }
    return year;
  }

  /**
   * The days of a range with their status, the school months they fall in and
   * the instructional-day count. The range is a school-calendar month, an
   * explicit from/to, or (by default) the whole academic year.
   */
  async range(schoolId: string, query: SchoolCalendarQuery, context: RequestContext): Promise<SchoolCalendarResponseDto> {
    const parts = query.includeCalendarDates || query.includeApprovedLeave ? this.partsWindow(query) : undefined;
    const [year, system, schoolWeek] = await Promise.all([
      this.academicYear(schoolId, query.academicYearId, context),
      this.calendarSystem(context.tenantId),
      this.schoolWeek(schoolId, context.tenantId, context),
    ]);
    const yearBounds = { startDate: year.startDate.slice(0, 10), endDate: year.endDate.slice(0, 10) };
    const { startDate, endDate } = this.window(query, system, yearBounds);
    const [days, blocks, terms, exams, fees, leave, calendarDates, approvedLeave, gradingPeriods] = await Promise.all([
      this.days(schoolId, year.yearId, startDate, endDate, { system, schoolWeek, year: yearBounds }, context),
      query.includeBlocks ? this.blocks(schoolId, year.yearId, startDate, endDate, context) : undefined,
      query.includeTerms ? this.terms(schoolId, year.yearId, startDate, endDate, context) : undefined,
      query.includeExams ? this.exams(schoolId, startDate, endDate, context) : undefined,
      query.includeFees ? this.fees(schoolId, year.yearId, startDate, endDate, context) : undefined,
      query.includeLeave ? this.leave(schoolId, startDate, endDate, context) : undefined,
      query.includeCalendarDates ? this.calendarDates(schoolId, parts!, context) : undefined,
      query.includeApprovedLeave ? this.approvedLeave(schoolId, parts!, context) : undefined,
      query.includeGradingPeriods ? this.gradingPeriods(schoolId, year.yearId, context) : undefined,
    ]);
    return {
      schoolId,
      academicYearId: year.yearId,
      calendarSystem: system,
      schoolWeek,
      startDate,
      endDate,
      ...(query.calendarMonth && { calendarMonth: query.calendarMonth }),
      instructionalDays: days.filter((d) => d.isInstructionalDay).length,
      months: monthsOf(days, system),
      days,
      ...(blocks && { blocks }),
      ...(terms !== undefined && { terms }),
      ...(exams !== undefined && { exams }),
      ...(fees !== undefined && { fees }),
      ...(leave !== undefined && { leave }),
      ...(calendarDates !== undefined && { calendarDates }),
      ...(approvedLeave !== undefined && { approvedLeave }),
      ...(gradingPeriods !== undefined && { gradingPeriods }),
    };
  }

  /**
   * The next `limit` holidays, vacations, events and exams from `today` (the
   * school's day) within the next 120 days. A layer the caller may not see or
   * that cannot be read is simply absent from the list.
   */
  async upcoming(schoolId: string, limit: number, context: RequestContext, now?: Date): Promise<SchoolCalendarUpcomingResponseDto> {
    const today = localIsoDate(await this.identityClient.getTenantTimezone(context).catch(() => null), now);
    const to = addDaysUTC(today, 120);
    const cal = await this.range(schoolId, { from: today, to, includeBlocks: true, includeExams: true }, context);
    const bs = (date: string) => {
      if (cal.calendarSystem !== 'bikram_sambat') return {};
      const { year, month, day } = gregorianToBs(date);
      return { startDateBs: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` };
    };
    const items: SchoolCalendarUpcomingItem[] = [
      ...(cal.blocks ?? []).map((b): SchoolCalendarUpcomingItem => ({
        kind: b.blockDescriptor === 'religious_festival' || b.blockDescriptor === 'school_vacation' || b.blockDescriptor === 'national_observance' ? 'holiday' : 'event',
        title: b.blockName,
        startDate: b.startDate,
        endDate: b.endDate,
        blockId: b.blockId,
      })),
      ...(cal.exams ?? []).map((e): SchoolCalendarUpcomingItem => ({ kind: 'exam', title: e.examName, startDate: e.startDate, endDate: e.endDate, examId: e.examId })),
    ]
      .filter((i) => i.endDate >= today)
      .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.title.localeCompare(b.title))
      .slice(0, limit)
      .map((i) => ({ ...i, ...bs(i.startDate < today ? today : i.startDate) }));
    return { schoolId, calendarSystem: cal.calendarSystem, items };
  }

  /** The year's terms overlapping the range; `null` when identity cannot answer. */
  private async terms(schoolId: string, academicYearId: string, startDate: string, endDate: string, context: RequestContext): Promise<Layer<SchoolCalendarTerm>> {
    try {
      const periods = await this.identityClient.getGradingPeriods(schoolId, academicYearId, this.identityCtx(context));
      return periods
        .filter((t) => t.isActive !== false && t.startDate.slice(0, 10) <= endDate && t.endDate.slice(0, 10) >= startDate)
        .map((t) => ({
          termId: t.termId,
          name: t.name,
          startDate: t.startDate.slice(0, 10),
          endDate: t.endDate.slice(0, 10),
          ...(t.examStartDate && { examStartDate: t.examStartDate.slice(0, 10) }),
          ...(t.examEndDate && { examEndDate: t.examEndDate.slice(0, 10) }),
        }))
        .sort((a, b) => a.startDate.localeCompare(b.startDate));
    } catch (err) {
      this.logger.warn(`calendar terms unavailable for ${schoolId}: ${(err as Error).message}`);
      return null;
    }
  }

  /** The school's live exams whose window overlaps the range (`exams:view`). */
  private async exams(schoolId: string, startDate: string, endDate: string, context: RequestContext): Promise<Layer<SchoolCalendarExam>> {
    if (!(await this.allowed('exams', 'view', schoolId, context))) return undefined;
    try {
      const rows = await this.queryAll(
        await this.tenantClient(context),
        this.dynamoDBClient!.getTableName(),
        context.tenantId,
        `EXAM#${schoolId}#`,
        'entityType = :entityType AND isActive = :active AND startDate <= :to AND endDate >= :from',
        { ':entityType': 'EXAM', ':active': true, ':from': startDate, ':to': endDate },
      );
      // #1921: a draft is private to the staff who set exams up.
      const seeDrafts = await this.allowed('exams', 'create', schoolId, context);
      return rows
        .filter((e) => seeDrafts || e.status !== 'draft')
        .map((e) => ({
          examId: String(e.examId),
          examName: String(e.examName),
          examType: String(e.examType),
          status: String(e.status),
          termId: String(e.termId ?? ''),
          startDate: String(e.startDate).slice(0, 10),
          endDate: String(e.endDate).slice(0, 10),
        }))
        .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.examName.localeCompare(b.examName));
    } catch (err) {
      this.logger.warn(`calendar exams unavailable for ${schoolId}: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Fee due dates from the school's fee schedules (fee structures), never from
   * invoices (`billing:view`). Read from the finance table through the
   * tenant-tagged session (TenantTemplateStack.applyAcademicsFinanceReadGrant).
   */
  private async fees(schoolId: string, academicYearId: string, startDate: string, endDate: string, context: RequestContext): Promise<Layer<SchoolCalendarFeeDue>> {
    if (!(await this.allowed('billing', 'view', schoolId, context))) return undefined;
    try {
      const rows = await this.queryAll(
        await this.tenantClient(context),
        financeTable(),
        context.tenantId,
        `FEE_STRUCTURE#${schoolId}#`,
        'entityType = :entityType AND isActive = :active AND attribute_not_exists(deletedAt) AND attribute_not_exists(duplicateOfFeeStructureId)',
        { ':entityType': 'FEE_STRUCTURE', ':active': true },
      );
      const fees = rows as unknown as FeeScheduleRow[];
      // A termly fee falls due once a term, so it needs the school's terms; without them it shows no dates.
      const terms = fees.some((f) => f.frequency === 'term')
        ? await this.identityClient.getGradingPeriods(schoolId, academicYearId, this.identityCtx(context))
          .then((periods) => periods.filter((t) => t.isActive !== false))
          .catch((err: Error) => {
            this.logger.warn(`calendar terms for termly fees unavailable for ${schoolId}: ${err.message}`);
            return [];
          })
        : [];
      const out: SchoolCalendarFeeDue[] = [];
      for (const fee of fees) {
        const dates = fee.frequency === 'term' ? termFeeDueDates(fee, terms, startDate, endDate) : feeDueDates(fee, startDate, endDate);
        for (const date of dates) {
          out.push({ date, feeStructureId: fee.feeStructureId, name: fee.name, feeType: fee.feeType, frequency: fee.frequency });
        }
      }
      return out.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
    } catch (err) {
      this.logger.warn(`calendar fee due dates unavailable for ${schoolId}: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Approved staff leave per day: names for TenantAdmin and the school's
   * Principal / VicePrincipal, counts for any other staff role, nothing for a
   * parent or student. Identity enforces the same split on its read.
   */
  private async leave(schoolId: string, startDate: string, endDate: string, context: RequestContext): Promise<Layer<SchoolCalendarLeaveDay>> {
    let view: 'names' | 'counts' | undefined;
    try {
      view = await this.leaveView(schoolId, context);
    } catch (err) {
      this.logger.warn(`calendar leave unavailable for ${schoolId}: role read failed: ${(err as Error).message}`);
      return null;
    }
    if (!view) return undefined;
    try {
      const read = await this.identityClient.listSchoolLeave(schoolId, { from: startDate, to: endDate, view }, this.identityCtx(context));
      if (read.truncated) return null;
      if (view === 'counts') return (read.days ?? []).filter((d) => d.count > 0).sort((a, b) => a.date.localeCompare(b.date));
      return leaveDays(read.rows ?? [], startDate, endDate, true);
    } catch (err) {
      this.logger.warn(`calendar leave unavailable for ${schoolId}: ${(err as Error).message}`);
      return null;
    }
  }

  /** What of the school's leave the caller reads: leaders names, other staff counts, anyone else nothing. */
  private async leaveView(schoolId: string, context: RequestContext): Promise<'names' | 'counts' | undefined> {
    if (context.role === 'TenantAdmin') return 'names';
    const role = await this.identityClient.getUserRole(context.userId, schoolId, this.identityCtx(context), context.email, context.emailVerified);
    const roles = role ? (role.roles ?? [role.role]) : [];
    if (roles.some((r) => LEADER_ROLES.has(r))) return 'names';
    return roles.some((r) => !NON_STAFF_ROLES.has(r)) ? 'counts' : undefined;
  }

  private partsWindow({ partsFrom, partsTo }: SchoolCalendarQuery): { from: string; to: string } {
    const valid = (d: string | undefined): d is string => !!d && ISO_DATE.test(d) && !Number.isNaN(Date.parse(d));
    if (!valid(partsFrom) || !valid(partsTo) || partsFrom > partsTo || partsTo >= addDaysUTC(partsFrom, MAX_PARTS_DAYS)) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: `include=calendarDates and approvedLeave need partsFrom and partsTo (YYYY-MM-DD), at most ${MAX_PARTS_DAYS} days.`,
        meta: { partsFrom, partsTo },
      });
    }
    return { from: partsFrom, to: partsTo };
  }

  private async calendarDates(schoolId: string, parts: { from: string; to: string }, context: RequestContext) {
    try {
      const page = await this.identityClient.readCalendarDates(schoolId, { ...parts, limit: CALENDAR_DATES_PART_LIMIT }, this.identityCtx(context));
      return page.hasMore ? null : page.items;
    } catch (err) {
      this.logger.warn(`calendar dates part unavailable for ${schoolId}: ${(err as Error).message}`);
      return null;
    }
  }

  /** The leaders' read only, as `GET /schools/:schoolId/leave` allows it; absent for everyone else. */
  private async approvedLeave(schoolId: string, parts: { from: string; to: string }, context: RequestContext) {
    try {
      if ((await this.leaveView(schoolId, context)) !== 'names') return undefined;
      const read = await this.identityClient.readApprovedSchoolLeave(schoolId, parts, this.identityCtx(context));
      return read.truncated ? null : read.items;
    } catch (err) {
      this.logger.warn(`calendar approved leave unavailable for ${schoolId}: ${(err as Error).message}`);
      return null;
    }
  }

  private async gradingPeriods(schoolId: string, academicYearId: string, context: RequestContext) {
    try {
      const page = await this.identityClient.readGradingPeriods(schoolId, academicYearId, this.identityCtx(context));
      return page.hasMore ? null : page.items;
    } catch (err) {
      this.logger.warn(`calendar grading periods unavailable for ${schoolId}: ${(err as Error).message}`);
      return null;
    }
  }

  /** A per-layer permission check, as PermissionGuard decides it (TenantAdmin bypasses; fail-closed). */
  private async allowed(resource: string, action: string, schoolId: string, context: RequestContext): Promise<boolean> {
    if (context.role === 'TenantAdmin') return true;
    const decision = await this.identityClient.checkPermission(context.userId, resource, action, schoolId, {
      tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role,
    } as unknown as RequestContext);
    return !!decision?.allowed;
  }

  private async tenantClient(context: RequestContext): Promise<DynamoDBDocumentClient> {
    if (!this.dynamoDBClient) throw new Error('DynamoDB client not wired');
    return this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
  }

  /** Every main-table row under the prefix that passes the filter, or a throw. */
  private async queryAll(
    client: DynamoDBDocumentClient,
    tableName: string,
    tenantId: string,
    skPrefix: string,
    filter: string,
    values: Record<string, unknown>,
  ): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let startKey: Record<string, unknown> | undefined;
    for (let page = 0; page < LAYER_MAX_PAGES; page++) {
      const result = await client.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'tenantId = :tenantId AND begins_with(entityKey, :skPrefix)',
        FilterExpression: filter,
        ExpressionAttributeValues: { ':tenantId': tenantId, ':skPrefix': skPrefix, ...values },
        ExclusiveStartKey: startKey,
      }));
      items.push(...((result.Items ?? []) as Record<string, unknown>[]));
      startKey = result.LastEvaluatedKey;
      if (!startKey) return items;
    }
    throw new Error(`${skPrefix.split('#')[0]} read unfinished after ${LAYER_MAX_PAGES} pages`);
  }

  /** The calendar blocks overlapping [startDate, endDate], read in full or the call fails. */
  private async blocks(schoolId: string, academicYearId: string, startDate: string, endDate: string, context: RequestContext): Promise<SchoolCalendarBlock[]> {
    const page = await this.identityClient
      .listCalendarBlocks(schoolId, { academicYearId, from: startDate, to: endDate }, this.identityCtx(context))
      .catch((err: Error) => {
        this.logger.warn(`calendar blocks unavailable for ${schoolId} ${startDate}..${endDate}: ${err.message}`);
        return null;
      });
    if (!page || page.hasMore) {
      throw new ServiceUnavailableException({
        code: 'SCHOOL_CALENDAR_INCOMPLETE',
        message: 'The school calendar could not be read in full. Retry.',
        meta: { startDate, endDate, part: 'blocks' },
      });
    }
    return page.items.map((b) => ({
      blockId: b.blockId,
      blockName: b.blockName,
      blockDescriptor: b.blockDescriptor,
      startDate: b.startDate,
      endDate: b.endDate,
      ...(b.childEventType && { childEventType: b.childEventType }),
      ...(typeof b.childDateCount === 'number' && { childDateCount: b.childDateCount }),
    }));
  }

  /** Every day of [startDate, endDate] classified; identity rows are read in full or the call fails. */
  async days(
    schoolId: string,
    academicYearId: string,
    startDate: string,
    endDate: string,
    opts: { system: SchoolCalendarSystem; schoolWeek: readonly number[]; year: { startDate: string; endDate: string } },
    context: RequestContext,
  ): Promise<SchoolCalendarDay[]> {
    const rows = new Map<string, CalendarDateResponse>();
    for (let from = startDate; from <= endDate; from = addDaysUTC(from, CALENDAR_READ_DAYS)) {
      const last = addDaysUTC(from, CALENDAR_READ_DAYS - 1);
      const to = last < endDate ? last : endDate;
      const page = await this.identityClient.listCalendarDates(
        schoolId, { academicYearId, startDate: from, endDate: to, limit: CALENDAR_READ_LIMIT }, this.identityCtx(context),
      );
      if (page.hasMore) {
        throw new ServiceUnavailableException({
          code: 'SCHOOL_CALENDAR_INCOMPLETE',
          message: 'The school calendar could not be read in full. Retry.',
          meta: { startDate: from, endDate: to },
        });
      }
      for (const r of page.items) rows.set(r.date.slice(0, 10), r);
    }
    return classifyDays(startDate, endDate, { ...opts, rows });
  }

  private window(query: SchoolCalendarQuery, system: SchoolCalendarSystem, year: { startDate: string; endDate: string }) {
    if (query.calendarMonth) {
      let month: { startDate: string; endDate: string };
      try {
        month = calendarMonthWindow(query.calendarMonth, system);
      } catch (err) {
        throw new BadRequestException({ code: 'INVALID_CALENDAR_MONTH', message: (err as Error).message, meta: { calendarMonth: query.calendarMonth, calendarSystem: system } });
      }
      // #1716: an AD month read as BS (2026-12 → 1970) is a valid BS month that no school year touches.
      if (month.endDate < year.startDate || month.startDate > year.endDate) {
        throw new BadRequestException({
          code: 'CALENDAR_MONTH_OUTSIDE_YEAR',
          message: `calendarMonth ${query.calendarMonth} is not in this academic year; give the month in the school's ${system === 'gregorian' ? 'Gregorian' : 'Bikram Sambat'} calendar.`,
          meta: { calendarMonth: query.calendarMonth, calendarSystem: system },
        });
      }
      return month;
    }
    if (!query.from && !query.to) return year;
    const startDate = query.from ?? year.startDate;
    const endDate = query.to ?? year.endDate;
    if (!ISO_DATE.test(startDate) || !ISO_DATE.test(endDate) || startDate > endDate) {
      throw new BadRequestException({ code: 'INVALID_DATE_RANGE', message: 'from and to must be YYYY-MM-DD with from on or before to.', meta: { from: query.from, to: query.to } });
    }
    if (addDaysUTC(startDate, MAX_RANGE_DAYS) <= endDate) {
      throw new BadRequestException({ code: 'INVALID_DATE_RANGE', message: `A range covers at most ${MAX_RANGE_DAYS} days.`, meta: { from: startDate, to: endDate } });
    }
    return { startDate, endDate };
  }

  private identityCtx(context: RequestContext) {
    return { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId } as RequestContext;
  }
}
