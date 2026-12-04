/**
 * Calendar Gate 1 (PR 1A — BE-PERM-0 + CF-01, CF-02, CF-05, CF-06, CF-09a)
 * Unit Tests
 *
 * Covers:
 * - BE-PERM-0 & CF-06: permission metadata & role tables for calendar-dates,
 *   calendar-blocks, holiday-seeds, calendar, academic-sessions, bell-schedules,
 *   class-periods, and family audience filtering on calendar events
 * - CF-01: generateCalendar reads school CONFIG schoolDays (Sun-Fri) with no days sent
 * - CF-02: schoolDays-aware isWeekend in CalendarDate, CalendarBlockService, and backfillWrongWeekends
 * - CF-05: bsMonth / from-to range reads, rejecting overloaded month, limit validation, cursor pagination
 * - CF-09a: audit emission for calendar-date writes and academic-session writes
 */
import 'reflect-metadata';
import { BadRequestException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSION_KEY } from '@app/auth';
import { CalendarDateController } from './calendar-date.controller';
import { CalendarController } from './calendar.controller';
import { AcademicSessionController } from './academic-session.controller';
import { BellScheduleController } from './bell-schedule.controller';
import { ClassPeriodController } from './class-period.controller';
import { CalendarBlockController } from '../calendar-blocks/calendar-block.controller';
import { HolidaySeedController } from '../holiday-seeds/holiday-seed.controller';
import { InternalAcademicYearsController } from '../academic-years/internal-academic-years.controller';
import { InternalApiKeyGuard } from '../common/guards/internal-api-key.guard';
import { CalendarDateService } from './calendar-date.service';
import { AcademicSessionService } from './academic-session.service';
import { CalendarBlockService } from '../calendar-blocks/calendar-block.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { isWeekend, numericSchoolDaysToDayNames } from '../common/entities/calendar-date.entity';
import { filterCalendarEventsForFamily, resolveFamilyViewerScope } from '../common/utils/calendar-audience';
import { computeCorrectedRow } from '../../../../../../scripts/backfill/calendar-date-weekends';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import type { RequestContext, GlobalRole } from '../common/entities/base.entity';

const TENANT_ID = 'tenant-cal-1';
const SCHOOL_ID = SCHOOL;
const AY_ID = 'ay-2083';

const adminCtx: RequestContext = {
  tenantId: TENANT_ID,
  userId: 'admin-1',
  email: 'admin@example.edu',
  globalRole: 'TenantAdmin' as GlobalRole,
  jwtToken: 'jwt-token',
};

const parentCtx: RequestContext = {
  tenantId: TENANT_ID,
  userId: 'parent-1',
  email: 'parent@example.edu',
  globalRole: 'TenantUser' as GlobalRole,
  jwtToken: 'jwt-token',
};

function makeDdbMock() {
  return {
    getClient: jest.fn().mockResolvedValue({ send: jest.fn().mockResolvedValue({}) }),
    getItem: jest.fn().mockResolvedValue(null),
    putItem: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn().mockResolvedValue(undefined),
    deleteItem: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    batchWrite: jest.fn().mockResolvedValue(undefined),
    batchWriteItems: jest.fn().mockResolvedValue(undefined),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    getTableName: jest.fn().mockReturnValue('test-identity-table'),
  };
}

// ============================================================================
// BE-PERM-0 & CF-06 — Permissions metadata & role tables
// ============================================================================

describe('BE-PERM-0 & CF-06 — Calendar permission metadata and role tables', () => {
  const reflector = new Reflector();

  it('CalendarDateController reads require calendar:view and writes require calendar:edit', () => {
    const readHandlers = [
      CalendarDateController.prototype.listCalendarDates,
      CalendarDateController.prototype.getCalendarStats,
      CalendarDateController.prototype.getCalendarDate,
    ];
    for (const h of readHandlers) {
      expect(reflector.get(PERMISSION_KEY, h)).toEqual({
        resource: 'calendar',
        action: 'view',
        schoolIdParam: 'schoolId',
      });
    }

    const writeHandlers = [
      CalendarDateController.prototype.createCalendarDate,
      CalendarDateController.prototype.updateCalendarDate,
      CalendarDateController.prototype.bulkCreateCalendarDates,
      CalendarDateController.prototype.bulkUpdateCalendarDates,
      CalendarDateController.prototype.generateCalendar,
    ];
    for (const h of writeHandlers) {
      expect(reflector.get(PERMISSION_KEY, h)).toEqual({
        resource: 'calendar',
        action: 'edit',
        schoolIdParam: 'schoolId',
      });
    }
  });

  it('CalendarBlockController reads use calendar:view and writes use calendar:edit with schoolId scope (CF-06)', () => {
    expect(reflector.get(PERMISSION_KEY, CalendarBlockController.prototype.list)).toEqual({
      resource: 'calendar',
      action: 'view',
      schoolIdParam: 'schoolId',
    });
    expect(reflector.get(PERMISSION_KEY, CalendarBlockController.prototype.getOne)).toEqual({
      resource: 'calendar',
      action: 'view',
      schoolIdParam: 'schoolId',
    });
    for (const h of [
      CalendarBlockController.prototype.create,
      CalendarBlockController.prototype.update,
      CalendarBlockController.prototype.delete,
    ]) {
      expect(reflector.get(PERMISSION_KEY, h)).toEqual({
        resource: 'calendar',
        action: 'edit',
        schoolIdParam: 'schoolId',
      });
    }
  });

  it('HolidaySeedController GET requires calendar:view with schoolIdParam and allowAnySchool (B3b)', () => {
    expect(reflector.get(PERMISSION_KEY, HolidaySeedController.prototype.resolve)).toEqual({
      resource: 'calendar',
      action: 'view',
      schoolIdParam: 'schoolId',
      allowAnySchool: true,
    });
  });

  it('Calendar, AcademicSession, BellSchedule, and ClassPeriod GETs require calendar:view', () => {
    for (const h of [
      CalendarController.prototype.listCalendars,
      CalendarController.prototype.getCalendar,
      AcademicSessionController.prototype.listSessions,
      AcademicSessionController.prototype.getSession,
      BellScheduleController.prototype.listBellSchedules,
      BellScheduleController.prototype.getBellSchedule,
      ClassPeriodController.prototype.listClassPeriods,
      ClassPeriodController.prototype.getClassPeriod,
    ]) {
      expect(reflector.get(PERMISSION_KEY, h)).toEqual({
        resource: 'calendar',
        action: 'view',
        schoolIdParam: 'schoolId',
      });
    }
  });

  it('B1: POST /calendar-blocks?schoolId=A with body.schoolId=B as Principal of A fails 400 SCHOOL_ID_MISMATCH', async () => {
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    const principal = await h.persona('Principal');
    const outcome = await h.call(
      principal,
      {
        controller: CalendarBlockController,
        handler: CalendarBlockController.prototype.create,
        query: { schoolId: SCHOOL_ID },
        body: { schoolId: 'school-other-b' },
      },
      async () => undefined,
    );
    expect(outcome).toEqual({ allowed: false, status: 400, code: 'SCHOOL_ID_MISMATCH' });
  });

  it('B3b: GET /holiday-seeds without schoolId (prod FE HolidaysPanel shape) allows active school roles and denies NoRole/InactiveRole/ExpiredRole', async () => {
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    const tableNoSchool = await roleTable(
      h,
      {
        controller: HolidaySeedController,
        handler: HolidaySeedController.prototype.resolve,
        query: { archetype: 'PABSON', region: 'NPL', year: '2083' },
      },
      async () => undefined,
    );
    expect(tableNoSchool).toMatchObject({
      TenantAdmin: 'allow',
      Principal: 'allow',
      VicePrincipal: 'allow',
      Teacher: 'allow',
      Accountant: 'allow',
      Staff: 'allow',
      Counselor: 'allow',
      Nurse: 'allow',
      Parent: 'allow',
      Student: 'allow',
      NoRole: 403,
      InactiveRole: 403,
      ExpiredRole: 403,
    });

    // When schoolId IS supplied, OtherSchoolRole is still denied (403)
    const h2 = createAccessHarness({ service: 'identity', includeClassGuards: true });
    const tableWithSchool = await roleTable(
      h2,
      {
        controller: HolidaySeedController,
        handler: HolidaySeedController.prototype.resolve,
        query: { archetype: 'PABSON', region: 'NPL', year: '2083', schoolId: SCHOOL_ID },
      },
      async () => undefined,
    );
    expect(tableWithSchool.OtherSchoolRole).toBe(403);
    expect(tableWithSchool.Principal).toBe('allow');
  });

  it('role table: CalendarBlockController POST allows TenantAdmin, Principal, VicePrincipal (own school) and denies Teacher, Accountant, Parent, OtherSchoolRole', async () => {
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    const table = await roleTable(
      h,
      {
        controller: CalendarBlockController,
        handler: CalendarBlockController.prototype.create,
        body: { schoolId: SCHOOL_ID },
      },
      async () => undefined,
    );
    expect(table).toEqual({
      TenantAdmin: 'allow',
      Principal: 'allow',
      VicePrincipal: 'allow',
      Teacher: 403,
      Accountant: 403,
      Staff: 403,
      Counselor: 403,
      Nurse: 403,
      Parent: 403,
      Student: 403,
      NoRole: 403,
      InactiveRole: 403,
      ExpiredRole: 403,
      OtherSchoolRole: 403,
    });
  });

  it('role table: CalendarDateController GET allows every school role (including Accountant, Nurse, Parent, Student) and denies OtherSchoolRole', async () => {
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    const table = await roleTable(
      h,
      {
        controller: CalendarDateController,
        handler: CalendarDateController.prototype.listCalendarDates,
        params: { schoolId: SCHOOL_ID },
      },
      async () => undefined,
    );
    expect(table).toEqual({
      TenantAdmin: 'allow',
      Principal: 'allow',
      VicePrincipal: 'allow',
      Teacher: 'allow',
      Accountant: 'allow',
      Staff: 'allow',
      Counselor: 'allow',
      Nurse: 'allow',
      Parent: 'allow',
      Student: 'allow',
      NoRole: 403,
      InactiveRole: 403,
      ExpiredRole: 403,
      OtherSchoolRole: 403,
    });
  });
});

// ============================================================================
// BE-PERM-0 — Family audience filtering
// ============================================================================

describe('BE-PERM-0 — Family audience filtering on calendar events', () => {
  const sampleEvents: any[] = [
    { eventType: 'holiday', description: 'Dashain', isAllDay: true },
    { eventType: 'teacher_only', description: 'Faculty grading retreat', isAllDay: true },
    { eventType: 'in_service', description: 'Staff PD', isAllDay: true },
    { eventType: 'parent_teacher_conference', description: 'PTM', isAllDay: true, audience: 'parents' },
    { eventType: 'exam_window', description: 'First Term exam', isAllDay: true },
    { eventType: 'school_program', description: 'Staff briefing', isAllDay: true, audience: 'faculty' },
    { eventType: 'school_program', description: 'Annual Day', isAllDay: true, audience: 'all' },
    { eventType: 'other', description: 'Parent coffee', isAllDay: false, audience: 'parents' },
  ];

  it('resolveFamilyViewerScope returns parent/student flags for family-only roles and null for staff or dual-role Teacher+Parent', () => {
    expect(resolveFamilyViewerScope(['Parent'])).toEqual({ isParent: true, isStudent: false });
    expect(resolveFamilyViewerScope(['Student'])).toEqual({ isParent: false, isStudent: true });
    expect(resolveFamilyViewerScope(['Parent', 'Student'])).toEqual({ isParent: true, isStudent: true });
    expect(resolveFamilyViewerScope(['Teacher', 'Parent'])).toBeNull();
    expect(resolveFamilyViewerScope(['Accountant'])).toBeNull();
  });

  it('Parent sees family/public events and never sees teacher_only, in_service, or faculty-only events', () => {
    const visible = filterCalendarEventsForFamily(sampleEvents, { isParent: true, isStudent: false });
    expect(visible.map((e) => e.description)).toEqual([
      'Dashain',
      'PTM',
      'First Term exam',
      'Annual Day',
      'Parent coffee',
    ]);
  });

  it('Student sees student/public events and never sees parent-only or faculty-only events', () => {
    const visible = filterCalendarEventsForFamily(sampleEvents, { isParent: false, isStudent: true });
    expect(visible.map((e) => e.description)).toEqual([
      'Dashain',
      'First Term exam',
      'Annual Day',
    ]);
  });

  it('CalendarDateService.listCalendarDates strips staff-only events and notes for Parent callers while preserving them for staff', async () => {
    const ddb = makeDdbMock();
    const audited = new AuditedWriteService(ddb as any);
    const service = new CalendarDateService(ddb as any, {} as any, {} as any, {} as any, audited);

    const row: any = {
      tenantId: TENANT_ID,
      entityKey: `SCHOOL#${SCHOOL_ID}#DATE#2026-11-16`,
      entityType: 'CALENDARDATE',
      schoolId: SCHOOL_ID,
      date: '2026-11-16',
      academicYearId: AY_ID,
      calendarEvents: sampleEvents,
      isInstructionalDay: true,
      isHoliday: false,
      isWeekend: false,
      dayOfWeek: 'monday',
      notes: 'Internal principal staffing note',
      createdAt: '2026-04-14T00:00:00Z',
      createdBy: 'admin-1',
      updatedAt: '2026-04-14T00:00:00Z',
      updatedBy: 'admin-1',
      version: 1,
    };

    ddb.query.mockResolvedValue({ items: [row], hasMore: false });
    ddb.getItem.mockImplementation((_c: any, _t: string, key: string) => {
      if (key.includes('#ROLE#')) {
        return Promise.resolve({ role: 'Parent', roles: ['Parent'], isActive: true });
      }
      return Promise.resolve(null);
    });

    const parentRes = await service.listCalendarDates(SCHOOL_ID, { from: '2026-11-16', to: '2026-11-16' }, parentCtx);
    expect(parentRes.items).toHaveLength(1);
    expect(parentRes.items[0].notes).toBeUndefined();
    expect(parentRes.items[0].calendarEvents.map((e) => e.description)).toEqual([
      'Dashain',
      'PTM',
      'First Term exam',
      'Annual Day',
      'Parent coffee',
    ]);

    const adminRes = await service.listCalendarDates(SCHOOL_ID, { from: '2026-11-16', to: '2026-11-16' }, adminCtx);
    expect(adminRes.items[0].notes).toBe('Internal principal staffing note');
    expect(adminRes.items[0].calendarEvents).toHaveLength(sampleEvents.length);
  });

  it('B4 (fail-closed): DDB role lookup error throws 503 CALENDAR_SCOPE_UNAVAILABLE and missing role returns strictest family scope', async () => {
    const ddb = makeDdbMock();
    const audited = new AuditedWriteService(ddb as any);
    const service = new CalendarDateService(ddb as any, {} as any, {} as any, {} as any, audited);

    const row: any = {
      tenantId: TENANT_ID,
      entityKey: `SCHOOL#${SCHOOL_ID}#DATE#2026-11-16`,
      entityType: 'CALENDARDATE',
      schoolId: SCHOOL_ID,
      date: '2026-11-16',
      academicYearId: AY_ID,
      calendarEvents: sampleEvents,
      isInstructionalDay: true,
      isHoliday: false,
      isWeekend: false,
      dayOfWeek: 'monday',
      notes: 'Confidential staff note',
      createdAt: '2026-04-14T00:00:00Z',
      createdBy: 'admin-1',
      updatedAt: '2026-04-14T00:00:00Z',
      updatedBy: 'admin-1',
      version: 1,
    };

    // 1. DDB error on role lookup -> 503 (never falls back to staff view)
    ddb.getItem.mockRejectedValueOnce(new Error('DDB throttled'));
    await expect(
      service.listCalendarDates(SCHOOL_ID, { from: '2026-11-16', to: '2026-11-16' }, parentCtx),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    ddb.getItem.mockResolvedValueOnce(row).mockRejectedValueOnce(new Error('DDB throttled'));
    await expect(service.getCalendarDate(SCHOOL_ID, '2026-11-16', parentCtx)).rejects.toMatchObject({
      response: { code: 'CALENDAR_SCOPE_UNAVAILABLE' },
    });

    // 2. Missing role row -> strictest family scope (strips teacher_only, in_service, faculty, parents, and notes)
    ddb.getItem.mockResolvedValueOnce(null);
    ddb.query.mockResolvedValueOnce({ items: [row], hasMore: false });
    const strictRes = await service.listCalendarDates(SCHOOL_ID, { from: '2026-11-16', to: '2026-11-16' }, parentCtx);
    expect(strictRes.items[0].notes).toBeUndefined();
    expect(strictRes.items[0].calendarEvents.map((e) => e.description)).toEqual([
      'Dashain',
      'First Term exam',
      'Annual Day',
    ]);
  });

  it('Item 5: CalendarBlockService hides staff-only blocks and strips description for family viewers', async () => {
    const ddb = makeDdbMock();
    const audited = new AuditedWriteService(ddb as any);
    const blockService = new CalendarBlockService(ddb as any, audited, {} as any);

    const staffBlock: any = {
      blockId: 'blk-staff',
      schoolId: SCHOOL_ID,
      tenantId: TENANT_ID,
      academicYearId: AY_ID,
      blockName: 'Faculty PD',
      blockDescriptor: 'other',
      startDate: '2026-11-10',
      endDate: '2026-11-11',
      childEventType: 'teacher_only',
      childDateCount: 2,
      description: 'Internal staffing agenda',
    };
    const publicBlock: any = {
      blockId: 'blk-dashain',
      schoolId: SCHOOL_ID,
      tenantId: TENANT_ID,
      academicYearId: AY_ID,
      blockName: 'Dashain Break',
      blockDescriptor: 'dashain',
      startDate: '2026-10-17',
      endDate: '2026-10-25',
      childEventType: 'holiday',
      childDateCount: 9,
      description: 'Internal logistics note',
    };

    ddb.getItem.mockImplementation((_c: any, _t: string, key: string) => {
      if (key.includes('#ROLE#')) return Promise.resolve({ role: 'Parent', roles: ['Parent'], isActive: true });
      if (key.includes('blk-staff')) return Promise.resolve(staffBlock);
      if (key.includes('blk-dashain')) return Promise.resolve(publicBlock);
      return Promise.resolve(null);
    });
    ddb.queryGSI.mockResolvedValue({ items: [staffBlock, publicBlock], hasMore: false });

    const listRes = await blockService.listBlocks({ schoolId: SCHOOL_ID } as any, parentCtx);
    expect(listRes.items.map((b) => b.blockId)).toEqual(['blk-dashain']);

    await expect(blockService.getBlock(SCHOOL_ID, 'blk-staff', parentCtx)).rejects.toMatchObject({
      response: { errorCode: 'BLOCK_NOT_FOUND' },
    });

    const parentPublic = await blockService.getBlock(SCHOOL_ID, 'blk-dashain', parentCtx);
    expect(parentPublic.blockName).toBe('Dashain Break');
    expect(parentPublic.description).toBeUndefined();

    // Staff still sees both blocks and descriptions
    const adminPublic = await blockService.getBlock(SCHOOL_ID, 'blk-dashain', adminCtx);
    expect(adminPublic.description).toBe('Internal logistics note');
  });
});

// ============================================================================
// CF-01 & CF-02 — schoolDays resolution, generateCalendar, blocks, backfill
// ============================================================================

describe('CF-01 & CF-02 — schoolDays weekend derivation and backfill', () => {
  it('isWeekend uses configured Sun-Fri schoolDays (Sunday=false, Saturday=true)', () => {
    const sunFri = numericSchoolDaysToDayNames([0, 1, 2, 3, 4, 5]);
    expect(isWeekend('2026-04-19', sunFri)).toBe(false); // Sunday
    expect(isWeekend('2026-04-18', sunFri)).toBe(true);  // Saturday
    expect(isWeekend('2026-04-19')).toBe(true);          // Default Mon-Fri
  });

  it('CF-01: generateCalendar reads SCHOOL#CONFIG.schoolDays (Sun-Fri) with no schoolDays sent and re-syncs term exam windows', async () => {
    const ddb = makeDdbMock();
    const audited = new AuditedWriteService(ddb as any);
    const academicYearsService = {
      getAcademicYear: jest.fn().mockResolvedValue({
        yearId: AY_ID,
        name: '2083',
        startDate: '2026-04-17', // Fri
        endDate: '2026-04-20',   // Mon (Fri, Sat, Sun, Mon)
      }),
      listGradingPeriods: jest.fn().mockResolvedValue({
        items: [
          {
            termId: 'term-1',
            name: 'First Term',
            startDate: '2026-04-17',
            endDate: '2026-04-20',
            examStartDate: '2026-04-19',
            examEndDate: '2026-04-20',
            isActive: true,
          },
        ],
      }),
      resyncTermExamWindow: jest.fn().mockResolvedValue({ added: 2, removed: 0, skipped: 0, updated: 0 }),
    };
    const sessionService = {
      listSessions: jest.fn().mockResolvedValue({ items: [] }),
    };
    const calendarService = {
      getOrCreateDefaultCalendar: jest.fn().mockResolvedValue({ calendarId: 'cal-1', academicYearId: AY_ID }),
      listCalendars: jest.fn().mockResolvedValue({ items: [{ calendarId: 'cal-1', academicYearId: AY_ID }] }),
      createCalendar: jest.fn(),
    };

    ddb.getItem.mockImplementation((_c: any, _t: string, key: string) => {
      if (key === `SCHOOL#${SCHOOL_ID}#CONFIG`) {
        return Promise.resolve({ schoolDays: [0, 1, 2, 3, 4, 5] });
      }
      return Promise.resolve(null);
    });

    const service = new CalendarDateService(
      ddb as any,
      academicYearsService as any,
      sessionService as any,
      calendarService as any,
      audited,
    );

    const result = await service.generateCalendar(
      SCHOOL_ID,
      AY_ID,
      { startDate: '2026-04-17', endDate: '2026-04-20', includeHolidays: false } as any,
      adminCtx,
    );

    // Fri (17), Sat (18 - weekend), Sun (19 - instructional!), Mon (20)
    expect(result.totalDays).toBe(4);
    expect(result.weekends).toBe(1);
    expect(result.instructionalDays).toBe(3);

    const writtenRows = ddb.batchWriteItems.mock.calls.flatMap((c: any[]) =>
      c[1].map((req: any) => req.PutRequest?.Item).filter(Boolean),
    );
    const satRow = writtenRows.find((r: any) => r.date === '2026-04-18');
    const sunRow = writtenRows.find((r: any) => r.date === '2026-04-19');
    expect(satRow).toMatchObject({ isWeekend: true, isInstructionalDay: false });
    expect(sunRow).toMatchObject({ isWeekend: false, isInstructionalDay: true });

    // CF-03 re-sync fired for active term
    expect(academicYearsService.resyncTermExamWindow).toHaveBeenCalledWith(
      SCHOOL_ID,
      AY_ID,
      expect.objectContaining({ termId: 'term-1', examStartDate: '2026-04-19' }),
      adminCtx,
    );
  });

  it('CF-02: CalendarBlockService.createBlock derives isWeekend from Sun-Fri schoolDays', async () => {
    const ddb = makeDdbMock();
    const audited = new AuditedWriteService(ddb as any);
    const ayService = {
      getAcademicYear: jest.fn().mockResolvedValue({
        yearId: AY_ID,
        startDate: '2026-04-14',
        endDate: '2027-04-13',
      }),
    };
    ddb.getItem.mockImplementation((_c: any, _t: string, key: string) => {
      if (key === `SCHOOL#${SCHOOL_ID}#CONFIG`) {
        return Promise.resolve({ schoolDays: [0, 1, 2, 3, 4, 5] });
      }
      return Promise.resolve(null);
    });

    const blockService = new CalendarBlockService(ddb as any, audited, ayService as any);
    await blockService.createBlock(
      {
        schoolId: SCHOOL_ID,
        academicYearId: AY_ID,
        name: 'Dashain Break',
        descriptor: 'dashain',
        startDate: '2026-10-17', // Saturday
        endDate: '2026-10-18',   // Sunday
        isInstructionalDay: false,
        mergeOverlaps: false,
      } as any,
      adminCtx,
    );

    const transactItems = ddb.transactWrite.mock.calls[0][1];
    const dateItems = transactItems
      .map((op: any) => op.Put?.Item)
      .filter((item: any) => item?.entityType === 'CALENDARDATE');
    const sat = dateItems.find((r: any) => r.date === '2026-10-17');
    const sun = dateItems.find((r: any) => r.date === '2026-10-18');
    expect(sat.isWeekend).toBe(true);
    expect(sun.isWeekend).toBe(false);
  });

  it('CF-02: computeCorrectedRow flips wrongly-marked Sunday weekend rows and preserves holiday/block rows', () => {
    const sunFri = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday'] as const;
    const plainWrongSunday: any = {
      tenantId: TENANT_ID,
      entityKey: `SCHOOL#${SCHOOL_ID}#DATE#2026-04-19`,
      entityType: 'CALENDARDATE',
      schoolId: SCHOOL_ID,
      date: '2026-04-19', // Sunday
      academicYearId: AY_ID,
      calendarEvents: [{ eventType: 'non_instructional_day', description: 'Weekend', isAllDay: true }],
      isInstructionalDay: false,
      isHoliday: false,
      isWeekend: true,
    };
    const holidayWrongSunday: any = {
      tenantId: TENANT_ID,
      entityKey: `SCHOOL#${SCHOOL_ID}#DATE#2026-10-18`,
      entityType: 'CALENDARDATE',
      schoolId: SCHOOL_ID,
      date: '2026-10-18', // Sunday inside Dashain
      academicYearId: AY_ID,
      calendarEvents: [{ eventType: 'holiday', description: 'Dashain', isAllDay: true }],
      isInstructionalDay: false,
      isHoliday: true,
      isWeekend: true,
      blockId: 'blk-1',
    };
    const correctSaturday: any = {
      tenantId: TENANT_ID,
      entityKey: `SCHOOL#${SCHOOL_ID}#DATE#2026-04-18`,
      entityType: 'CALENDARDATE',
      schoolId: SCHOOL_ID,
      date: '2026-04-18', // Saturday
      academicYearId: AY_ID,
      calendarEvents: [{ eventType: 'non_instructional_day', description: 'Weekend', isAllDay: true }],
      isInstructionalDay: false,
      isHoliday: false,
      isWeekend: true,
    };

    const fixedPlain = computeCorrectedRow(plainWrongSunday, sunFri, '2026-05-01T00:00:00Z');
    expect(fixedPlain).toMatchObject({
      isWeekend: false,
      isInstructionalDay: true,
      calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }],
    });

    const fixedHoliday = computeCorrectedRow(holidayWrongSunday, sunFri, '2026-05-01T00:00:00Z');
    expect(fixedHoliday).toMatchObject({
      isWeekend: false,
      isInstructionalDay: false,
      isHoliday: true,
      blockId: 'blk-1',
    });

    expect(computeCorrectedRow(correctSaturday, sunFri, '2026-05-01T00:00:00Z')).toBeNull();
  });
});

// ============================================================================
// CF-05 — Range reads, bsMonth, limit validation, cursor pagination
// ============================================================================

describe('CF-05 — CalendarDate range reads, bsMonth, B3a Gregorian month shim, limit validation, and cursor pagination', () => {
  it('B3a: controller maps prod FE Gregorian month=YYYY-MM to from/to, rejects bare/malformed month, rejects month+from, and validates limit', async () => {
    const svc = { listCalendarDates: jest.fn().mockResolvedValue({ items: [], hasMore: false }) };
    const controller = new CalendarDateController(svc as any);
    const tenant = { tenantId: TENANT_ID, userId: 'u1', email: 'u@example.edu', globalRole: 'TenantAdmin' } as any;
    const req = { headers: { authorization: 'Bearer tok' } } as any;

    // Exact prod FE usePortalCalendarDates shape: ?academicYearId=y&month=2026-12
    await controller.listCalendarDates(
      SCHOOL_ID, AY_ID, '', '', '', '', '', '', '', '', '2026-12', '', '', tenant, req,
    );
    expect(svc.listCalendarDates).toHaveBeenCalledWith(
      SCHOOL_ID,
      expect.objectContaining({
        academicYearId: AY_ID,
        from: '2026-12-01',
        to: '2026-12-31',
      }),
      expect.anything(),
    );

    // Bare BS/numeric month or non-Gregorian year is still rejected with INVALID_QUERY_PARAM
    for (const badMonth of ['8', '08', '2083-08', 'not-a-month']) {
      await expect(
        controller.listCalendarDates(
          SCHOOL_ID, '', '', '', '', '', '', '', '', '', badMonth, '', '', tenant, req,
        ),
      ).rejects.toMatchObject({ response: { code: 'INVALID_QUERY_PARAM' } });
    }

    // Combining month=2026-12 with from/bsMonth is rejected with INVALID_DATE_RANGE
    await expect(
      controller.listCalendarDates(
        SCHOOL_ID, '', '', '', '2026-12-01', '', '', '', '', '', '2026-12', '', '', tenant, req,
      ),
    ).rejects.toMatchObject({ response: { code: 'INVALID_DATE_RANGE' } });

    for (const badLimit of ['0', '401', '-5', 'abc']) {
      await expect(
        controller.listCalendarDates(
          SCHOOL_ID, '', '', '', '', '', '', '', '', '', '', badLimit, '', tenant, req,
        ),
      ).rejects.toMatchObject({ response: { code: 'INVALID_LIMIT' } });
    }
  });

  it('service resolves bsMonth=2083-08 to exact AD bounds, rejects combining bsMonth+from, and paginates with cursor', async () => {
    const ddb = makeDdbMock();
    const audited = new AuditedWriteService(ddb as any);
    const service = new CalendarDateService(ddb as any, {} as any, {} as any, {} as any, audited);

    await expect(
      service.listCalendarDates(SCHOOL_ID, { bsMonth: '2083-08', from: '2026-11-01' }, adminCtx),
    ).rejects.toMatchObject({ response: { code: 'INVALID_DATE_RANGE' } });

    const dates = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-12-16'];
    ddb.query.mockResolvedValue({
      items: dates.map((d) => ({
        tenantId: TENANT_ID,
        entityKey: `SCHOOL#${SCHOOL_ID}#DATE#${d}`,
        entityType: 'CALENDARDATE',
        schoolId: SCHOOL_ID,
        date: d,
        academicYearId: AY_ID,
        calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }],
        isInstructionalDay: true,
        isHoliday: false,
        isWeekend: false,
        dayOfWeek: 'monday',
        createdAt: '2026-04-14T00:00:00Z',
        createdBy: 'admin-1',
        updatedAt: '2026-04-14T00:00:00Z',
        updatedBy: 'admin-1',
        version: 1,
      })),
      hasMore: false,
    });

    // bsMonth=2083-08 is Mangsir 2083 (2026-11-17..2026-12-15) -> 3 matching rows (17, 18, 19)
    const page1 = await service.listCalendarDates(SCHOOL_ID, { bsMonth: '2083-08', limit: 2 }, adminCtx);
    expect(page1.items.map((i) => i.date)).toEqual(['2026-11-17', '2026-11-18']);
    expect(page1.hasMore).toBe(true);
    expect(page1.lastEvaluatedKey).toBeTruthy();

    const page2 = await service.listCalendarDates(
      SCHOOL_ID,
      { bsMonth: '2083-08', limit: 2, cursor: page1.lastEvaluatedKey },
      adminCtx,
    );
    expect(page2.items.map((i) => i.date)).toEqual(['2026-11-19']);
    expect(page2.hasMore).toBe(false);
    expect(page2.lastEvaluatedKey).toBeUndefined();
  });
});

// ============================================================================
// CF-09a — Audit writes for calendar dates & academic sessions
// ============================================================================

describe('CF-09a — Audit rows for calendar dates and academic sessions', () => {
  it('createCalendarDate, updateCalendarDate, bulkCreateCalendarDates, bulkUpdateCalendarDates emit CALENDAR_DATE audit rows', async () => {
    const ddb = makeDdbMock();
    const audited = new AuditedWriteService(ddb as any);
    const ayStub = { getAcademicYear: jest.fn().mockResolvedValue({ yearId: AY_ID }) };
    const service = new CalendarDateService(ddb as any, ayStub as any, {} as any, {} as any, audited);

    // createCalendarDate
    await service.createCalendarDate(
      SCHOOL_ID,
      AY_ID,
      {
        date: '2026-05-10',
        calendarEvents: [{ eventType: 'holiday', description: 'Local Holiday', isAllDay: true }],
      } as any,
      adminCtx,
    );
    const auditPuts = () =>
      ddb.putItem.mock.calls.map((c: any[]) => c[1]).filter((i: any) => i?.entityType === 'AUDIT_LOG');
    expect(auditPuts().some((a: any) => a.targetEntity === 'CALENDAR_DATE' && a.action === 'create')).toBe(true);

    // updateCalendarDate
    ddb.getItem.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      entityKey: `SCHOOL#${SCHOOL_ID}#DATE#2026-05-10`,
      entityType: 'CALENDARDATE',
      schoolId: SCHOOL_ID,
      date: '2026-05-10',
      academicYearId: AY_ID,
      calendarEvents: [{ eventType: 'holiday', description: 'Local Holiday', isAllDay: true }],
      isInstructionalDay: false,
      isHoliday: true,
      isWeekend: false,
      dayOfWeek: 'sunday',
      version: 1,
    });
    ddb.updateItem.mockResolvedValueOnce({
      schoolId: SCHOOL_ID,
      date: '2026-05-10',
      academicYearId: AY_ID,
      calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }],
      isInstructionalDay: true,
      isHoliday: false,
      isWeekend: false,
      dayOfWeek: 'sunday',
      createdAt: '2026-05-01T00:00:00Z',
      updatedAt: '2026-05-02T00:00:00Z',
    });
    await service.updateCalendarDate(
      SCHOOL_ID,
      '2026-05-10',
      { isInstructionalDay: true, calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }] } as any,
      adminCtx,
    );
    expect(auditPuts().some((a: any) => a.targetEntity === 'CALENDAR_DATE' && a.action === 'update')).toBe(true);

    // bulkCreateCalendarDates
    await service.bulkCreateCalendarDates(
      SCHOOL_ID,
      AY_ID,
      [{ date: '2026-05-11', calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }] }] as any,
      adminCtx,
    );
    expect(
      auditPuts().some(
        (a: any) =>
          a.targetEntity === 'CALENDAR_DATE' &&
          a.action === 'create' &&
          Array.isArray(a.changes) &&
          a.changes.some((c: any) => c.field === 'createdCount' && c.newValue === 1),
      ),
    ).toBe(true);

    // bulkUpdateCalendarDates
    ddb.getItem.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      entityKey: `SCHOOL#${SCHOOL_ID}#DATE#2026-05-11`,
      entityType: 'CALENDARDATE',
      schoolId: SCHOOL_ID,
      date: '2026-05-11',
      academicYearId: AY_ID,
      calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }],
      isInstructionalDay: true,
      isHoliday: false,
      isWeekend: false,
      dayOfWeek: 'monday',
      version: 1,
    });
    ddb.updateItem.mockResolvedValueOnce({
      schoolId: SCHOOL_ID,
      date: '2026-05-11',
      academicYearId: AY_ID,
      calendarEvents: [{ eventType: 'weather_day', description: 'Heavy rain', isAllDay: true }],
      isInstructionalDay: false,
      isHoliday: false,
      isWeekend: false,
      dayOfWeek: 'monday',
    });
    await service.bulkUpdateCalendarDates(
      SCHOOL_ID,
      {
        dates: ['2026-05-11'],
        updates: {
          calendarEvents: [{ eventType: 'weather_day', description: 'Heavy rain', isAllDay: true }],
          isInstructionalDay: false,
        },
      } as any,
      adminCtx,
    );
    expect(
      auditPuts().some(
        (a: any) =>
          a.targetEntity === 'CALENDAR_DATE' &&
          a.targetEntityId === `${SCHOOL_ID}::bulk` &&
          a.action === 'update',
      ),
    ).toBe(true);
  });

  it('AcademicSessionService emits ACADEMIC_SESSION audit rows on create, update, and delete', async () => {
    const ddb = makeDdbMock();
    const audited = new AuditedWriteService(ddb as any);
    const ayService = {
      getAcademicYear: jest.fn().mockResolvedValue({
        yearId: AY_ID,
        startDate: '2026-04-14',
        endDate: '2027-04-13',
      }),
      listGradingPeriods: jest.fn().mockResolvedValue({ items: [] }),
      createGradingPeriod: jest.fn().mockResolvedValue({ termId: 't-1' }),
    };
    const service = new AcademicSessionService(ddb as any, ayService as any, audited);

    const created = await service.createSession(
      SCHOOL_ID,
      {
        academicYearId: AY_ID,
        sessionName: 'First Term',
        termDescriptor: 'first_quarter',
        beginDate: '2026-04-14',
        endDate: '2026-07-15',
        totalInstructionalDays: 65,
      } as any,
      adminCtx,
    );

    const auditPuts = () =>
      ddb.putItem.mock.calls.map((c: any[]) => c[1]).filter((i: any) => i?.entityType === 'AUDIT_LOG');
    expect(auditPuts().some((a: any) => a.targetEntity === 'ACADEMIC_SESSION' && a.action === 'create')).toBe(true);

    // updateSession
    const existingSession: any = {
      tenantId: TENANT_ID,
      entityKey: `SCHOOL#${SCHOOL_ID}#SESSION#${created.academicSessionId}`,
      entityType: 'ACADEMIC_SESSION',
      sessionId: created.academicSessionId,
      schoolId: SCHOOL_ID,
      academicYearId: AY_ID,
      sessionName: 'First Term',
      termDescriptor: 'first_quarter',
      beginDate: '2026-04-14',
      endDate: '2026-07-15',
      totalInstructionalDays: 65,
      isActive: true,
      version: 1,
    };
    ddb.getItem.mockResolvedValueOnce(existingSession);
    ddb.updateItem.mockResolvedValueOnce({ ...existingSession, sessionName: 'Term 1 Updated', version: 2 });
    await service.updateSession(SCHOOL_ID, created.academicSessionId, { sessionName: 'Term 1 Updated' } as any, adminCtx);
    expect(auditPuts().some((a: any) => a.targetEntity === 'ACADEMIC_SESSION' && a.action === 'update')).toBe(true);

    // deleteSession
    ddb.getItem.mockResolvedValueOnce(existingSession);
    await service.deleteSession(SCHOOL_ID, created.academicSessionId, adminCtx);
    expect(auditPuts().some((a: any) => a.targetEntity === 'ACADEMIC_SESSION' && a.action === 'delete')).toBe(true);
  });

  it('Item 14: updateCalendarDate redacts raw notes text in CALENDAR_DATE audit rows', async () => {
    const ddb = makeDdbMock();
    const audited = new AuditedWriteService(ddb as any);
    const service = new CalendarDateService(ddb as any, {} as any, {} as any, {} as any, audited);

    ddb.getItem.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      entityKey: `SCHOOL#${SCHOOL_ID}#DATE#2026-05-12`,
      entityType: 'CALENDARDATE',
      schoolId: SCHOOL_ID,
      date: '2026-05-12',
      academicYearId: AY_ID,
      calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }],
      isInstructionalDay: true,
      isHoliday: false,
      isWeekend: false,
      dayOfWeek: 'tuesday',
      notes: 'Previous confidential staffing note',
      version: 1,
    });
    ddb.updateItem.mockResolvedValueOnce({
      schoolId: SCHOOL_ID,
      date: '2026-05-12',
      academicYearId: AY_ID,
      calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }],
      isInstructionalDay: true,
      isHoliday: false,
      isWeekend: false,
      dayOfWeek: 'tuesday',
      notes: 'New confidential staffing note',
    });

    await service.updateCalendarDate(
      SCHOOL_ID,
      '2026-05-12',
      { notes: 'New confidential staffing note' } as any,
      adminCtx,
    );

    const audit = ddb.putItem.mock.calls
      .map((c: any[]) => c[1])
      .find((i: any) => i?.entityType === 'AUDIT_LOG' && i.targetEntity === 'CALENDAR_DATE');
    expect(audit).toBeDefined();
    expect(JSON.stringify(audit)).not.toContain('confidential staffing note');
    expect(audit.changes).toContainEqual({ field: 'notes', oldValue: '[present]', newValue: '[updated]' });
  });
});

// ============================================================================
// B2 — InternalApiKeyGuard & InternalAcademicYearsController
// ============================================================================

describe('B2 — Server-internal enrollmentsClosedAt stamp endpoint', () => {
  const prevKey = process.env.INTERNAL_API_KEY;
  afterEach(() => {
    if (prevKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = prevKey;
  });

  it('InternalApiKeyGuard rejects missing or wrong x-internal-api-key with 401 and allows valid key', () => {
    process.env.INTERNAL_API_KEY = 'secret-internal-key-test';
    const guard = new InternalApiKeyGuard();
    const makeCtx = (headers: Record<string, string>) =>
      ({ switchToHttp: () => ({ getRequest: () => ({ headers }) }) }) as any;

    expect(() => guard.canActivate(makeCtx({}))).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(makeCtx({ 'x-internal-api-key': 'wrong-key' }))).toThrow(UnauthorizedException);
    expect(guard.canActivate(makeCtx({ 'x-internal-api-key': 'secret-internal-key-test' }))).toBe(true);
  });

  it('InternalAcademicYearsController validates schoolId/closedAt and delegates to AcademicYearsService.markEnrollmentsClosed', async () => {
    const aySvc = { markEnrollmentsClosed: jest.fn().mockResolvedValue({ yearId: AY_ID, enrollmentsClosedAt: '2027-04-10T00:00:00.000Z' }) };
    const ctrl = new InternalAcademicYearsController(aySvc as any);
    const tenant = { tenantId: TENANT_ID, userId: 'u1', email: 'u@example.edu', globalRole: 'TenantUser' } as any;
    const req = { headers: { authorization: 'Bearer tok' } } as any;

    await expect(
      ctrl.markEnrollmentsClosed(AY_ID, { schoolId: '' } as any, tenant, req),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      ctrl.markEnrollmentsClosed(AY_ID, { schoolId: SCHOOL_ID, closedAt: 'not-a-date' }, tenant, req),
    ).rejects.toBeInstanceOf(BadRequestException);

    const res = await ctrl.markEnrollmentsClosed(
      AY_ID,
      { schoolId: SCHOOL_ID, closedAt: '2027-04-10T00:00:00.000Z' },
      tenant,
      req,
    );
    expect(res.enrollmentsClosedAt).toBe('2027-04-10T00:00:00.000Z');
    expect(aySvc.markEnrollmentsClosed).toHaveBeenCalledWith(
      SCHOOL_ID,
      AY_ID,
      '2027-04-10T00:00:00.000Z',
      expect.objectContaining({ tenantId: TENANT_ID, userId: 'u1' }),
    );
  });
});
