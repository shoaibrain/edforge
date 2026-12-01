/**
 * Calendar Gate 1 PR 1B Unit Suite — SEED-01 + RO-01a
 *
 * Verifies:
 *   - SEED-01:
 *     * Nepal locale loader (`getHolidaysForLocale`) and `np-2026-2027.json`
 *       agree 100% with canonical `PABSON:NPL:2083` (Dashain, Tihar, Buddha
 *       Jayanti) and expose provisional `PABSON:NPL:2084` dates with `source`.
 *     * `AcademicYearsService.createHoliday` persists provenance `source` and
 *       reconciles confirmed re-imports (in-place confirmation and moved-date
 *       re-keying with `movedFrom` + audit trail).
 *     * `generateCalendarDatesForRange` carries `source` onto CalendarDate events.
 *   - RO-01a:
 *     * `POST /schools/:schoolId/academic-years/:yearId/rollover` dryRun lists
 *       all objects with zero writes.
 *     * BS month-length clamping & month-end preservation: BS 2083 Poush 30 ->
 *       BS 2084 Poush 29 (`clamped: true, monthEndPreserved: true`).
 *     * Apply creates next year in `planning` (`isCurrent: false`), copies active
 *       terms only, preserves school week, carries forward open-ended bell
 *       schedules, clones year-bounded bell schedules (`isDefault: false`), and
 *       emits audit rows.
 *     * Re-running rollover is idempotent (`alreadyExists: true`, zero duplicates).
 *     * Role-table permission enforcement on `rolloverAcademicYear`.
 */

import 'reflect-metadata';
import { ForbiddenException, BadRequestException, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  HOLIDAY_SEEDS,
  expandHolidaySeedToLocaleHolidays,
  bsToGregorian,
} from '@aibrains/shared-types';
import { getHolidaysForLocale } from '../data/holidays';
import { AcademicYearsService } from '../academic-years/academic-years.service';
import { AcademicYearsController } from '../academic-years/academic-years.controller';
import { PermissionGuard } from '../common/guards/permission.guard';
import { DEFAULT_ROLE_PERMISSIONS } from '../common/entities/role-assignment.entity';
import { matchesPermission } from '../common/utils/permission-matcher';
import { generateCalendarDatesForRange } from '../common/entities/calendar-date.entity';
import type { RequestContext, GlobalRole, SchoolRole } from '../common/entities/base.entity';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- verify JSON parity
const np2026Json: Array<{ date: string; name: string; eventType: string }> = require('../data/holidays/np-2026-2027.json');

describe('Calendar Gate 1 PR 1B — SEED-01 + RO-01a', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const schoolA = '22222222-2222-4222-8222-222222222222';
  const schoolB = '33333333-3333-4333-8333-333333333333';

  const adminCtx: RequestContext = {
    tenantId,
    userId: 'user-admin',
    email: 'admin@example.edu',
    globalRole: 'TenantAdmin' as GlobalRole,
    jwtToken: 'jwt-token',
  };

  describe('SEED-01: Locale reconciliation & provenance propagation', () => {
    it('reconciles getHolidaysForLocale("np") and np-2026-2027.json with canonical PABSON:NPL:2083', () => {
      const canonical2083 = expandHolidaySeedToLocaleHolidays(HOLIDAY_SEEDS['PABSON:NPL:2083']);
      const fromLoader = getHolidaysForLocale('np', '2026-04-14', '2027-04-14');

      expect(fromLoader.map((h) => ({ date: h.date, name: h.name, eventType: h.eventType }))).toEqual(
        canonical2083.map((h) => ({ date: h.date, name: h.name, eventType: h.eventType })),
      );
      expect(np2026Json).toEqual(
        canonical2083.map((h) => ({ date: h.date, name: h.name, eventType: h.eventType })),
      );

      // Explicitly pin previously-divergent festival dates
      expect(fromLoader.find((h) => h.name === 'Buddha Jayanti')?.date).toBe('2026-05-01');
      expect(fromLoader.filter((h) => h.name === 'Dashain').map((h) => h.date)).toEqual([
        '2026-10-17', '2026-10-18', '2026-10-19', '2026-10-20', '2026-10-21',
        '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25',
      ]);
      expect(fromLoader.filter((h) => h.name === 'Tihar').map((h) => h.date)).toEqual([
        '2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12',
      ]);
      expect(fromLoader.every((h) => h.source?.status === 'confirmed')).toBe(true);
    });

    it('serves provisional BS 2084 holidays via getHolidaysForLocale("np") with source.status="provisional"', () => {
      const fromLoader2084 = getHolidaysForLocale('np', '2027-04-15', '2028-04-13');
      expect(fromLoader2084.length).toBe(35);
      expect(fromLoader2084.every((h) => h.source?.seedId === 'PABSON:NPL:2084')).toBe(true);
      expect(fromLoader2084.every((h) => h.source?.status === 'provisional')).toBe(true);
      expect(fromLoader2084.some((h) => h.name === 'Summer Vacation')).toBe(false);
    });

    it('generateCalendarDatesForRange stamps holiday/break source provenance onto CalendarDate events', () => {
      const provenance = {
        seedId: 'PABSON:NPL:2084',
        version: '2084.0-provisional',
        status: 'provisional' as const,
      };
      const rows = generateCalendarDatesForRange(
        tenantId,
        schoolA,
        'ay-2084',
        '2027-05-19',
        '2027-05-21',
        {
          schoolDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
          holidays: [{ date: '2027-05-20', name: 'Buddha Jayanti', eventType: 'holiday', source: provenance }],
        },
      );
      const buddhaRow = rows.find((r) => r.date === '2027-05-20');
      expect(buddhaRow?.calendarEvents[0].source).toEqual(provenance);
    });

    it('AcademicYearsService.createHoliday reconciles provisional -> confirmed in place and reports moved dates', async () => {
      const store = new Map<string, any>();
      const ddbMock: any = {
        getClient: jest.fn().mockResolvedValue({}),
        putItem: jest.fn(async (_c, item) => {
          store.set(item.entityKey, item);
        }),
        deleteItem: jest.fn(async (_c, _t, key) => {
          store.delete(key);
        }),
        query: jest.fn(async (_c, _t, prefix) => ({
          items: [...store.values()].filter((v) => v.entityKey.startsWith(prefix)),
          hasMore: false,
        })),
      };
      const auditedMock: any = { emit: jest.fn().mockResolvedValue(undefined) };
      const svc = new AcademicYearsService(ddbMock, auditedMock);

      // 1. Provisional import
      const created = await svc.createHoliday(
        schoolA,
        'ay-2084',
        {
          name: 'Buddha Jayanti',
          date: '2027-05-20',
          holidayType: 'federal',
          source: { seedId: 'PABSON:NPL:2084', version: '2084.0-provisional', status: 'provisional' },
        },
        adminCtx,
      );
      expect(created.reconciled).toBe('created');
      expect(created.source?.status).toBe('provisional');

      // 2. Confirmed re-import on same date -> status becomes confirmed, holidayId preserved
      const confirmed = await svc.createHoliday(
        schoolA,
        'ay-2084',
        {
          name: 'Buddha Jayanti',
          date: '2027-05-20',
          holidayType: 'federal',
          source: { seedId: 'PABSON:NPL:2084', version: '2084.1', status: 'confirmed' },
        },
        adminCtx,
      );
      expect(confirmed.holidayId).toBe(created.holidayId);
      expect(confirmed.reconciled).toBe('confirmed');
      expect(confirmed.source).toEqual({
        seedId: 'PABSON:NPL:2084',
        version: '2084.1',
        status: 'confirmed',
      });
      expect(confirmed.movedFrom).toBeUndefined();

      // 3. Confirmed re-import with moved lunar date -> old key deleted, new key written, movedFrom returned
      const moved = await svc.createHoliday(
        schoolA,
        'ay-2084',
        {
          name: 'Buddha Jayanti',
          date: '2027-05-21',
          holidayType: 'federal',
          source: { seedId: 'PABSON:NPL:2084', version: '2084.2', status: 'confirmed' },
        },
        adminCtx,
      );
      expect(moved.holidayId).toBe(created.holidayId);
      expect(moved.date).toBe('2027-05-21');
      expect(moved.reconciled).toBe('moved');
      expect(moved.movedFrom).toEqual({ date: '2027-05-20' });
      expect(store.has(`SCHOOL#${schoolA}#YEAR#ay-2084#HOLIDAY#2027-05-20`)).toBe(false);
      expect(store.has(`SCHOOL#${schoolA}#YEAR#ay-2084#HOLIDAY#2027-05-21`)).toBe(true);
    });
  });

  describe('RO-01a: Academic year rollover (dry-run, BS clamping, apply, idempotency)', () => {
    function buildInMemoryService() {
      const store = new Map<string, any>();
      const ddbMock: any = {
        getTableName: () => 'test-table',
        getClient: jest.fn().mockResolvedValue({}),
        getItem: jest.fn(async (_c, _t, key) => store.get(key) ?? null),
        putItem: jest.fn(async (_c, item) => {
          store.set(item.entityKey, JSON.parse(JSON.stringify(item)));
        }),
        updateItem: jest.fn(async (_c, _t, key, _expr, values) => {
          const item = store.get(key);
          if (item && values[':sid']) item.academicSessionId = values[':sid'];
          return item;
        }),
        deleteItem: jest.fn(async (_c, _t, key) => {
          store.delete(key);
        }),
        query: jest.fn(async (_c, _t, prefix, filterExpr, exprVals) => {
          let items = [...store.values()].filter((v) => v.entityKey.startsWith(prefix));
          if (filterExpr === 'entityType = :entityType' && exprVals?.[':entityType']) {
            items = items.filter((v) => v.entityType === exprVals[':entityType']);
          }
          return { items, hasMore: false };
        }),
      };
      const auditedMock: any = { emit: jest.fn().mockResolvedValue(undefined) };
      const svc = new AcademicYearsService(ddbMock, auditedMock);
      return { store, ddbMock, auditedMock, svc };
    }

    it('dryRun lists target year, BS-clamped terms (Poush 30 -> Poush 29), schoolWeek, and bellSchedules with ZERO writes', async () => {
      const { store, ddbMock, auditedMock, svc } = buildInMemoryService();
      const ay2083Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

      store.set('METADATA', { tenantId, entityKey: 'METADATA', entityType: 'TENANT', archetype: 'PABSON' });
      store.set('SETTINGS#WORKSPACE', { tenantId, entityKey: 'SETTINGS#WORKSPACE', calendarSystem: 'bikram_sambat' });
      store.set(`SCHOOL#${schoolA}#CONFIG`, {
        tenantId,
        entityKey: `SCHOOL#${schoolA}#CONFIG`,
        schoolDays: [0, 1, 2, 3, 4, 5], // Sun-Fri
      });
      store.set(`SCHOOL#${schoolA}#YEAR#${ay2083Id}`, {
        tenantId,
        entityKey: `SCHOOL#${schoolA}#YEAR#${ay2083Id}`,
        entityType: 'ACADEMIC_YEAR',
        yearId: ay2083Id,
        schoolId: schoolA,
        name: 'BS 2083',
        shortName: '2083',
        startDate: '2026-04-14',
        endDate: '2027-04-14',
        startDateBS: '2083/01/01',
        endDateBS: '2083/12/30',
        status: 'active',
        isCurrent: true,
        calendarType: 'annual',
        createdAt: '2026-04-01T00:00:00Z',
        updatedAt: '2026-04-01T00:00:00Z',
      });
      // Term 3 ends on BS 2083 Poush 30 (2027-01-14) -> MUST map to BS 2084 Poush 29 (2028-01-14)
      store.set(`SCHOOL#${schoolA}#YEAR#${ay2083Id}#TERM#term-3`, {
        tenantId,
        entityKey: `SCHOOL#${schoolA}#YEAR#${ay2083Id}#TERM#term-3`,
        entityType: 'TERM',
        termId: 'term-3',
        yearId: ay2083Id,
        schoolId: schoolA,
        name: 'Third Terminal',
        shortName: 'T3',
        termType: 'quarter',
        sequence: 3,
        startDate: bsToGregorian(2083, 7, 1),
        endDate: bsToGregorian(2083, 9, 30), // Poush 30, 2083 = 2027-01-14
        examStartDate: '2027-01-05',
        examEndDate: '2027-01-12',
        isActive: true,
        createdAt: '2026-04-01T00:00:00Z',
        updatedAt: '2026-04-01T00:00:00Z',
      });
      // Open-ended bell schedule (carries forward) + year-bounded bell schedule (cloned)
      store.set(`SCHOOL#${schoolA}#BELL#bell-open`, {
        tenantId,
        entityKey: `SCHOOL#${schoolA}#BELL#bell-open`,
        entityType: 'BELLSCHEDULE',
        bellScheduleId: 'bell-open',
        schoolId: schoolA,
        bellScheduleName: 'Regular Shift',
        dayType: 'regular',
        classPeriods: [],
        totalInstructionalTime: 300,
        effectiveDate: '2026-04-14',
        isDefault: true,
        isActive: true,
      });
      store.set(`SCHOOL#${schoolA}#BELL#bell-bounded`, {
        tenantId,
        entityKey: `SCHOOL#${schoolA}#BELL#bell-bounded`,
        entityType: 'BELLSCHEDULE',
        bellScheduleId: 'bell-bounded',
        schoolId: schoolA,
        bellScheduleName: 'Winter Shift',
        dayType: 'special',
        classPeriods: [],
        totalInstructionalTime: 270,
        effectiveDate: '2026-11-16',
        endDate: '2027-02-12',
        isDefault: false,
        isActive: true,
      });

      const dry = await svc.rolloverAcademicYear(schoolA, ay2083Id, { dryRun: true }, adminCtx);

      expect(dry.dryRun).toBe(true);
      expect(dry.alreadyExists).toBe(false);
      expect(dry.calendarSystem).toBe('bikram_sambat');
      expect(dry.targetYear).toMatchObject({
        action: 'create',
        name: 'BS 2084',
        shortName: '2084',
        startDate: '2027-04-15',
        endDate: '2028-04-13',
        startDateBS: '2084/01/01',
        endDateBS: '2084/12/30',
        status: 'planning',
        isCurrent: false,
        rolledOverFromYearId: ay2083Id,
      });
      expect(dry.terms).toHaveLength(1);
      expect(dry.terms[0]).toMatchObject({
        action: 'create',
        name: 'Third Terminal',
        endDateBS: '2084/09/29',
        endDate: bsToGregorian(2084, 9, 29),
        clamped: true,
        monthEndPreserved: true,
      });
      expect(dry.schoolWeek).toEqual({
        schoolDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
        action: 'preserved',
      });
      expect(dry.bellSchedules).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ bellScheduleName: 'Regular Shift', action: 'carry_forward' }),
          expect.objectContaining({ bellScheduleName: 'Winter Shift', action: 'create', isDefault: false }),
        ]),
      );
      expect(ddbMock.putItem).not.toHaveBeenCalled();
      expect(auditedMock.emit).not.toHaveBeenCalled();

      // Apply rollover
      const applied = await svc.rolloverAcademicYear(schoolA, ay2083Id, { dryRun: false }, adminCtx);
      expect(applied.dryRun).toBe(false);
      expect(applied.alreadyExists).toBe(false);
      expect(applied.targetYear.yearId).toBeDefined();
      expect(applied.targetYear.status).toBe('planning');
      expect(applied.targetYear.isCurrent).toBe(false);
      expect(applied.summary).toEqual({
        yearCreated: true,
        termsCreated: 1,
        termsExisting: 0,
        bellSchedulesCreated: 1,
        bellSchedulesCarriedForward: 1,
      });
      // Source year remains current & untouched
      expect(store.get(`SCHOOL#${schoolA}#YEAR#${ay2083Id}`).isCurrent).toBe(true);
      // Audit rows emitted for ACADEMIC_YEAR, GRADING_PERIOD, BELL_SCHEDULE
      const auditedEntities = auditedMock.emit.mock.calls.map((c: any[]) => c[1].targetEntity);
      expect(auditedEntities).toEqual(expect.arrayContaining(['ACADEMIC_YEAR', 'GRADING_PERIOD', 'BELL_SCHEDULE']));

      // Idempotent re-run creates ZERO duplicates
      const putCallsBefore = ddbMock.putItem.mock.calls.length;
      const rerun = await svc.rolloverAcademicYear(schoolA, ay2083Id, { dryRun: false }, adminCtx);
      expect(rerun.alreadyExists).toBe(true);
      expect(rerun.targetYear.action).toBe('already_exists');
      expect(rerun.targetYear.yearId).toBe(applied.targetYear.yearId);
      expect(rerun.summary).toEqual({
        yearCreated: false,
        termsCreated: 0,
        termsExisting: 1,
        bellSchedulesCreated: 0,
        bellSchedulesCarriedForward: 1,
      });
      expect(ddbMock.putItem.mock.calls.length).toBe(putCallsBefore);
    });
  });

  describe('RO-01a: PermissionGuard role-table enforcement & B1 schoolId consistency', () => {
    const reflector = new Reflector();

    function makeContext(
      globalRole: string,
      schoolIdParam: string,
      extra?: { querySchoolId?: string; bodySchoolId?: string },
    ): ExecutionContext {
      return {
        getHandler: () => AcademicYearsController.prototype.rolloverAcademicYear,
        getClass: () => AcademicYearsController,
        switchToHttp: () => ({
          getRequest: () => ({
            params: { schoolId: schoolIdParam, yearId: 'ay-2083' },
            query: extra?.querySchoolId ? { schoolId: extra.querySchoolId } : {},
            body: {
              dryRun: true,
              ...(extra?.bodySchoolId ? { schoolId: extra.bodySchoolId } : {}),
            },
            user: {
              tenantId,
              userId: 'actor-1',
              email: 'actor@example.edu',
              globalRole,
            },
            headers: { authorization: 'Bearer test-jwt' },
          }),
        }),
      } as unknown as ExecutionContext;
    }

    const cases: Array<{ label: string; globalRole: string; schoolRoles: Array<{ schoolId: string; role: SchoolRole; isActive: boolean }>; allowed: boolean }> = [
      { label: 'TenantAdmin org-wide', globalRole: 'TenantAdmin', schoolRoles: [], allowed: true },
      {
        label: 'Principal on own school',
        globalRole: 'TenantUser',
        schoolRoles: [{ schoolId: schoolA, role: 'Principal', isActive: true }],
        allowed: true,
      },
      {
        label: 'VicePrincipal on own school (denied — lacks scheduling:create, matches createAcademicYear)',
        globalRole: 'TenantUser',
        schoolRoles: [{ schoolId: schoolA, role: 'VicePrincipal', isActive: true }],
        allowed: false,
      },
      {
        label: 'Principal on DIFFERENT school (cross-school denied)',
        globalRole: 'TenantUser',
        schoolRoles: [{ schoolId: schoolB, role: 'Principal', isActive: true }],
        allowed: false,
      },
      {
        label: 'Teacher on own school (denied)',
        globalRole: 'TenantUser',
        schoolRoles: [{ schoolId: schoolA, role: 'Teacher', isActive: true }],
        allowed: false,
      },
      {
        label: 'Parent on own school (denied)',
        globalRole: 'TenantUser',
        schoolRoles: [{ schoolId: schoolA, role: 'Parent', isActive: true }],
        allowed: false,
      },
    ];

    it.each(cases)('$label -> allowed=$allowed', async ({ globalRole, schoolRoles, allowed }) => {
      const rolesMock: any = {
        checkPermission: jest.fn(async (dto: { schoolId: string; resource: any; action: any }) => {
          const match = schoolRoles.find((r) => r.schoolId === dto.schoolId && r.isActive);
          if (!match) return { allowed: false, reason: 'No active role at school' };
          const perms = DEFAULT_ROLE_PERMISSIONS[match.role] ?? [];
          return { allowed: perms.some((p) => matchesPermission(p, dto.resource, dto.action)) };
        }),
      };
      const ddbStub: any = { getClient: jest.fn(), getItem: jest.fn() };
      const guard = new PermissionGuard(reflector, rolesMock, ddbStub);
      const ctx = makeContext(globalRole, schoolA);
      if (allowed) {
        await expect(guard.canActivate(ctx)).resolves.toBe(true);
      } else {
        await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
      }
    });

    it('rejects B1 schoolId mismatch across path param and query/body with 400 BadRequestException', async () => {
      const rolesMock: any = { checkPermission: jest.fn() };
      const ddbStub: any = { getClient: jest.fn(), getItem: jest.fn() };
      const guard = new PermissionGuard(reflector, rolesMock, ddbStub);

      await expect(
        guard.canActivate(makeContext('TenantAdmin', schoolA, { bodySchoolId: schoolB })),
      ).rejects.toThrow(BadRequestException);
      expect(rolesMock.checkPermission).not.toHaveBeenCalled();
    });
  });
});
