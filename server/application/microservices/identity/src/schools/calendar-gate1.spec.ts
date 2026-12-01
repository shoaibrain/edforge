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
import { BadRequestException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSION_KEY } from '@app/auth';
import { CalendarDateController } from './calendar-date.controller';
import { CalendarController } from './calendar.controller';
import { AcademicSessionController } from './academic-session.controller';
import { BellScheduleController } from './bell-schedule.controller';
import { ClassPeriodController } from './class-period.controller';
import { CalendarBlockController } from '../calendar-blocks/calendar-block.controller';
import { HolidaySeedController } from '../holiday-seeds/holiday-seed.controller';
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

  it('HolidaySeedController GET requires calendar:view with schoolIdParam', () => {
    expect(reflector.get(PERMISSION_KEY, HolidaySeedController.prototype.resolve)).toEqual({
      resource: 'calendar',
      action: 'view',
      schoolIdParam: 'schoolId',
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

  it('CF-02: backfillWrongWeekends flips wrongly-marked Sunday weekend rows and preserves holiday/block rows', async () => {
    const ddb = makeDdbMock();
    const audited = new AuditedWriteService(ddb as any);
    const service = new CalendarDateService(ddb as any, {} as any, {} as any, {} as any, audited);

    ddb.getItem.mockImplementation((_c: any, _t: string, key: string) => {
      if (key === `SCHOOL#${SCHOOL_ID}#CONFIG`) {
        return Promise.resolve({ schoolDays: [0, 1, 2, 3, 4, 5] });
      }
      return Promise.resolve(null);
    });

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
      dayOfWeek: 'sunday',
      version: 1,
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
      dayOfWeek: 'sunday',
      version: 1,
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
      dayOfWeek: 'saturday',
      version: 1,
    };

    ddb.query.mockResolvedValue({
      items: [plainWrongSunday, holidayWrongSunday, correctSaturday],
      hasMore: false,
    });

    // Dry run writes nothing
    const dryReport = await service.backfillWrongWeekends(SCHOOL_ID, AY_ID, adminCtx, { dryRun: true });
    expect(dryReport).toMatchObject({
      schoolId: SCHOOL_ID,
      academicYearId: AY_ID,
      dryRun: true,
      scanned: 3,
      corrected: 2,
      correctedDates: ['2026-04-19', '2026-10-18'],
    });
    expect(ddb.putItem).not.toHaveBeenCalled();

    // Apply writes corrected rows + audit row
    const applyReport = await service.backfillWrongWeekends(SCHOOL_ID, AY_ID, adminCtx, { dryRun: false });
    expect(applyReport.corrected).toBe(2);
    const written = ddb.putItem.mock.calls.map((c: any[]) => c[1]).filter((r: any) => r?.entityType === 'CALENDARDATE');
    const fixedPlain = written.find((r: any) => r.date === '2026-04-19');
    const fixedHoliday = written.find((r: any) => r.date === '2026-10-18');
    expect(fixedPlain).toMatchObject({
      isWeekend: false,
      isInstructionalDay: true,
      calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }],
    });
    expect(fixedHoliday).toMatchObject({
      isWeekend: false,
      isInstructionalDay: false,
      isHoliday: true,
      blockId: 'blk-1',
    });

    // CLI helper agrees
    const cliFix = computeCorrectedRow({ ...plainWrongSunday }, ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday'], '2026-05-01T00:00:00Z');
    expect(cliFix).toMatchObject({ isWeekend: false, isInstructionalDay: true });
  });
});

// ============================================================================
// CF-05 — Range reads, bsMonth, limit validation, cursor pagination
// ============================================================================

describe('CF-05 — CalendarDate range reads, bsMonth, limit validation, and cursor pagination', () => {
  it('controller rejects overloaded `month` param with INVALID_QUERY_PARAM and bad `limit` with INVALID_LIMIT', async () => {
    const svc = { listCalendarDates: jest.fn() };
    const controller = new CalendarDateController(svc as any);
    const tenant = { tenantId: TENANT_ID, userId: 'u1', email: 'u@example.edu', globalRole: 'TenantAdmin' } as any;
    const req = { headers: { authorization: 'Bearer tok' } } as any;

    await expect(
      controller.listCalendarDates(
        SCHOOL_ID, '', '', '', '', '', '', '', '', '', '2026-11', '', '', tenant, req,
      ),
    ).rejects.toMatchObject({ response: { code: 'INVALID_QUERY_PARAM' } });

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

    const dates = ['2026-11-15', '2026-11-16', '2026-11-17', '2026-11-18', '2026-12-16'];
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

    // bsMonth=2083-08 is Mangsir 2083 (2026-11-16..2026-12-15) -> 3 matching rows (16, 17, 18)
    const page1 = await service.listCalendarDates(SCHOOL_ID, { bsMonth: '2083-08', limit: 2 }, adminCtx);
    expect(page1.items.map((i) => i.date)).toEqual(['2026-11-16', '2026-11-17']);
    expect(page1.hasMore).toBe(true);
    expect(page1.lastEvaluatedKey).toBeTruthy();

    const page2 = await service.listCalendarDates(
      SCHOOL_ID,
      { bsMonth: '2083-08', limit: 2, cursor: page1.lastEvaluatedKey },
      adminCtx,
    );
    expect(page2.items.map((i) => i.date)).toEqual(['2026-11-18']);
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
});
