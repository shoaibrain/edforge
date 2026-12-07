import { BadRequestException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  ARCHETYPE_SCHOOL_DAYS,
  getArchetypeDefaults,
  type SchoolCalendarBlock,
  type SchoolCalendarDay,
  type SchoolCalendarResponseDto,
  type SchoolCalendarSystem,
} from '@aibrains/shared-types';
import { IdentityClientService, type AcademicYearResponse, type CalendarDateResponse } from './identity-client.service';
import { TenantMetadataReaderService } from './tenant-metadata-reader.service';
import { resolveArchetypeOrDegrade } from './resolve-archetype';
import { addDaysUTC, calendarMonthWindow, classifyDays, monthsOf } from '../school-calendar';
import type { RequestContext } from '../entities/base.entity';

const FALLBACK_SCHOOL_WEEK = [1, 2, 3, 4, 5];
/** One identity read covers at most this many days; a year is ≤ 366. */
const CALENDAR_READ_DAYS = 370;
const CALENDAR_READ_LIMIT = 400;
const MAX_RANGE_DAYS = 732;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface SchoolCalendarQuery {
  academicYearId?: string;
  calendarMonth?: string;
  from?: string;
  to?: string;
  includeBlocks?: boolean;
}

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
    const [year, system, schoolWeek] = await Promise.all([
      this.academicYear(schoolId, query.academicYearId, context),
      this.calendarSystem(context.tenantId),
      this.schoolWeek(schoolId, context.tenantId, context),
    ]);
    const yearBounds = { startDate: year.startDate.slice(0, 10), endDate: year.endDate.slice(0, 10) };
    const { startDate, endDate } = this.window(query, system, yearBounds);
    const [days, blocks] = await Promise.all([
      this.days(schoolId, year.yearId, startDate, endDate, { system, schoolWeek, year: yearBounds }, context),
      query.includeBlocks ? this.blocks(schoolId, year.yearId, startDate, endDate, context) : undefined,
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
    };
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
      try {
        return calendarMonthWindow(query.calendarMonth, system);
      } catch (err) {
        throw new BadRequestException({ code: 'INVALID_CALENDAR_MONTH', message: (err as Error).message, meta: { calendarMonth: query.calendarMonth, calendarSystem: system } });
      }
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
