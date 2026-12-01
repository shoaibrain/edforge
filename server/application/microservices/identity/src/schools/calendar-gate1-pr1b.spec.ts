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
import {
  ForbiddenException,
  BadRequestException,
  ConflictException,
  ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  HOLIDAY_SEEDS,
  expandHolidaySeedToLocaleHolidays,
  bsToGregorian,
} from '@aibrains/shared-types';
import { getHolidaysForLocale } from '../data/holidays';
import {
  AcademicYearsService,
  rolloverTargetYearId,
  rolloverTermId,
  rolloverSessionId,
  rolloverBellScheduleId,
} from '../academic-years/academic-years.service';
import { AcademicYearsController } from '../academic-years/academic-years.controller';
import { AcademicSessionService } from './academic-session.service';
import { CalendarBlockService } from '../calendar-blocks/calendar-block.service';
import { CalendarDateService } from './calendar-date.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { DEFAULT_ROLE_PERMISSIONS } from '../common/entities/role-assignment.entity';
import { matchesPermission } from '../common/utils/permission-matcher';
import { generateCalendarDatesForRange } from '../common/entities/calendar-date.entity';
import { computeHolidayFingerprint } from '../common/utils/holiday-seed-provenance';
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

  /**
   * Build an in-memory DynamoDB mock that enforces `attribute_not_exists(entityKey)`
   * on `putItem` and real atomic `TransactWrite` (`Put` + `Delete` conditions) with
   * optional async microtask yields so concurrent calls truly race.
   */
  function buildAtomicInMemoryDdb(options: { yieldOnReads?: boolean } = {}) {
    const store = new Map<string, any>();
    const maybeYield = async () => {
      if (options.yieldOnReads) {
        await new Promise((r) => setImmediate(r));
      }
    };

    const ddbMock: any = {
      getTableName: () => 'test-table',
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn(async (_c, _t, key) => {
        await maybeYield();
        const found = store.get(key);
        return found ? JSON.parse(JSON.stringify(found)) : null;
      }),
      putItem: jest.fn(async (_c, item, conditionExpr?: string) => {
        if (conditionExpr === 'attribute_not_exists(entityKey)' && store.has(item.entityKey)) {
          const err = new Error('The conditional request failed');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        store.set(item.entityKey, JSON.parse(JSON.stringify(item)));
      }),
      updateItem: jest.fn(async (_c, _t, key, _expr, values) => {
        const item = store.get(key);
        if (item && values?.[':sid']) item.academicSessionId = values[':sid'];
        return item ? JSON.parse(JSON.stringify(item)) : null;
      }),
      deleteItem: jest.fn(async (_c, _t, key) => {
        store.delete(key);
      }),
      query: jest.fn(async (_c, _t, prefix, filterExpr, exprVals) => {
        await maybeYield();
        let items = [...store.values()]
          .filter((v) => v.entityKey.startsWith(prefix))
          .map((v) => JSON.parse(JSON.stringify(v)));
        if (filterExpr === 'entityType = :entityType' && exprVals?.[':entityType']) {
          items = items.filter((v) => v.entityType === exprVals[':entityType']);
        }
        return { items, hasMore: false };
      }),
      transactWrite: jest.fn(async (_c, transactItems: any[]) => {
        // Phase 1: check all conditions atomically before mutating anything
        const reasons: Array<{ Code: string }> = [];
        let canceled = false;
        for (const op of transactItems) {
          if (op.Put) {
            const key = op.Put.Item.entityKey;
            if (op.Put.ConditionExpression === 'attribute_not_exists(entityKey)' && store.has(key)) {
              reasons.push({ Code: 'ConditionalCheckFailed' });
              canceled = true;
            } else {
              reasons.push({ Code: 'None' });
            }
          } else if (op.Delete) {
            const key = op.Delete.Key.entityKey;
            const existing = store.get(key);
            const expectedId = op.Delete.ExpressionAttributeValues?.[':holidayId'];
            if (
              op.Delete.ConditionExpression === 'holidayId = :holidayId' &&
              (!existing || existing.holidayId !== expectedId)
            ) {
              reasons.push({ Code: 'ConditionalCheckFailed' });
              canceled = true;
            } else {
              reasons.push({ Code: 'None' });
            }
          } else {
            reasons.push({ Code: 'None' });
          }
        }
        if (canceled) {
          const err: any = new Error('Transaction cancelled');
          err.name = 'TransactionCanceledException';
          err.CancellationReasons = reasons;
          throw err;
        }
        // Phase 2: apply all operations
        for (const op of transactItems) {
          if (op.Put) {
            store.set(op.Put.Item.entityKey, JSON.parse(JSON.stringify(op.Put.Item)));
          } else if (op.Delete) {
            store.delete(op.Delete.Key.entityKey);
          }
        }
      }),
    };

    const auditedMock: any = { emit: jest.fn().mockResolvedValue(undefined) };
    const svc = new AcademicYearsService(ddbMock, auditedMock);
    const sessionSvc = new AcademicSessionService(ddbMock, svc, auditedMock);
    (svc as any).academicSessionService = sessionSvc;
    return { store, ddbMock, auditedMock, svc, sessionSvc };
  }

  describe('SEED-01: Locale reconciliation, server-verified provenance (S2), & atomic moves (S1)', () => {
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
      const provenance = HOLIDAY_SEEDS['PABSON:NPL:2084'].source;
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

    it('S2: rejects client-forged provenance (confirmed on provisional 2084, fake version, unknown seedId) with 400 across holidays, blocks, and generateCalendar', async () => {
      const { ddbMock, auditedMock, svc } = buildAtomicInMemoryDdb();
      const blockSvc = new CalendarBlockService(ddbMock, auditedMock, svc);
      const calSvc = new CalendarDateService(ddbMock, svc, {} as any, {} as any, auditedMock);

      const forgedCases = [
        { seedId: 'PABSON:NPL:2084', version: '2084.1', status: 'confirmed' as const },
        { seedId: 'PABSON:NPL:2084', version: 'made-up', status: 'provisional' as const },
        { seedId: 'PABSON:NPL:2084', version: '2084.0-provisional', status: 'confirmed' as const },
        { seedId: 'UNKNOWN:SEED:9999', version: '1.0', status: 'confirmed' as const },
      ];

      for (const forged of forgedCases) {
        await expect(
          svc.createHoliday(
            schoolA,
            'ay-2084',
            { name: 'Buddha Jayanti', date: '2027-05-20', holidayType: 'federal', source: forged },
            adminCtx,
          ),
        ).rejects.toThrow(BadRequestException);

        await expect(
          blockSvc.createBlock(
            {
              schoolId: schoolA,
              academicYearId: 'ay-2084',
              blockName: 'Dashain',
              blockDescriptor: 'religious_festival',
              startDate: '2027-10-06',
              endDate: '2027-10-14',
              childEventType: 'break',
              source: forged,
            },
            adminCtx,
          ),
        ).rejects.toThrow(BadRequestException);

        await expect(
          calSvc.generateCalendar(
            schoolA,
            'ay-2084',
            {
              startDate: '2027-04-15',
              endDate: '2027-04-20',
              mode: 'merge',
              holidays: [{ date: '2027-04-15', name: 'New Year', eventType: 'holiday', source: forged }],
            },
            adminCtx,
          ),
        ).rejects.toThrow(BadRequestException);
      }

      expect(ddbMock.putItem).not.toHaveBeenCalled();
    });

    it('S1: reconciles unmodified provisional -> confirmed in place and atomically moves dates via TransactWrite', async () => {
      const { store, ddbMock, svc } = buildAtomicInMemoryDdb();
      const canonical2083 = HOLIDAY_SEEDS['PABSON:NPL:2083'].source;

      // Seed a previously-imported unmodified provisional BS 2083 holiday
      const existingId = 'hol-buddha-2083';
      store.set(`SCHOOL#${schoolA}#YEAR#ay-2083#HOLIDAY#2026-04-30`, {
        tenantId,
        entityKey: `SCHOOL#${schoolA}#YEAR#ay-2083#HOLIDAY#2026-04-30`,
        entityType: 'HOLIDAY',
        holidayId: existingId,
        yearId: 'ay-2083',
        schoolId: schoolA,
        name: 'Buddha Jayanti',
        date: '2026-04-30',
        holidayType: 'federal',
        affectsStudents: true,
        affectsStaff: true,
        source: { seedId: 'PABSON:NPL:2083', version: '2083.0-provisional', status: 'provisional' },
        importedFingerprint: computeHolidayFingerprint({
          name: 'Buddha Jayanti',
          date: '2026-04-30',
          holidayType: 'federal',
          affectsStudents: true,
          affectsStaff: true,
        }),
        createdAt: '2026-01-01T00:00:00Z',
        createdBy: 'user-admin',
        updatedAt: '2026-01-01T00:00:00Z',
        updatedBy: 'user-admin',
        version: 1,
      });

      // 1. Confirmed re-import with shifted date -> atomic TransactWrite (Put + Delete)
      const moved = await svc.createHoliday(
        schoolA,
        'ay-2083',
        {
          name: 'Buddha Jayanti',
          date: '2026-05-01',
          holidayType: 'federal',
          source: canonical2083,
        },
        adminCtx,
      );
      expect(moved.holidayId).toBe(existingId);
      expect(moved.date).toBe('2026-05-01');
      expect(moved.reconciled).toBe('moved');
      expect(moved.movedFrom).toEqual({ date: '2026-04-30' });
      expect(moved.source).toEqual(canonical2083);
      expect(ddbMock.transactWrite).toHaveBeenCalledTimes(1);
      expect(ddbMock.deleteItem).not.toHaveBeenCalled();
      expect(store.has(`SCHOOL#${schoolA}#YEAR#ay-2083#HOLIDAY#2026-04-30`)).toBe(false);
      expect(store.has(`SCHOOL#${schoolA}#YEAR#ay-2083#HOLIDAY#2026-05-01`)).toBe(true);

      // 2. Re-import on same date (provisional -> confirmed in place)
      store.get(`SCHOOL#${schoolA}#YEAR#ay-2083#HOLIDAY#2026-05-01`).source = {
        seedId: 'PABSON:NPL:2083',
        version: '2083.0-provisional',
        status: 'provisional',
      };
      const confirmed = await svc.createHoliday(
        schoolA,
        'ay-2083',
        {
          name: 'Buddha Jayanti',
          date: '2026-05-01',
          holidayType: 'federal',
          source: canonical2083,
        },
        adminCtx,
      );
      expect(confirmed.holidayId).toBe(existingId);
      expect(confirmed.reconciled).toBe('confirmed');
      expect(confirmed.movedFrom).toBeUndefined();
    });

    it('S1: atomic move collision returns 409 HOLIDAY_DATE_CONFLICT with both rows and leaves BOTH rows untouched', async () => {
      const { store, svc } = buildAtomicInMemoryDdb();
      const canonical2084 = HOLIDAY_SEEDS['PABSON:NPL:2084'].source;

      // Seeded Dashain on 2027-10-06 (unmodified)
      const dashain = await svc.createHoliday(
        schoolA,
        'ay-2084',
        {
          name: 'Dashain',
          date: '2027-10-06',
          holidayType: 'federal',
          source: canonical2084,
        },
        adminCtx,
      );

      // Operator custom holiday on 2027-10-05
      const foundationDay = await svc.createHoliday(
        schoolA,
        'ay-2084',
        {
          name: 'School Foundation Day',
          date: '2027-10-05',
          holidayType: 'school',
        },
        adminCtx,
      );

      // Re-import Dashain moved to 2027-10-05 -> MUST fail 409 HOLIDAY_DATE_CONFLICT
      let caught: any;
      try {
        await svc.createHoliday(
          schoolA,
          'ay-2084',
          {
            name: 'Dashain',
            date: '2027-10-05',
            holidayType: 'federal',
            source: canonical2084,
          },
          adminCtx,
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ConflictException);
      const response = caught.getResponse();
      expect(response.errorCode).toBe('HOLIDAY_DATE_CONFLICT');
      expect(response.details.movingHoliday.holidayId).toBe(dashain.holidayId);
      expect(response.details.conflictingHoliday.holidayId).toBe(foundationDay.holidayId);
      expect(response.details.conflictingHoliday.name).toBe('School Foundation Day');

      // Atomic rollback guarantee: BOTH rows remain completely untouched
      expect(store.get(`SCHOOL#${schoolA}#YEAR#ay-2084#HOLIDAY#2027-10-05`)?.name).toBe('School Foundation Day');
      expect(store.get(`SCHOOL#${schoolA}#YEAR#ay-2084#HOLIDAY#2027-10-06`)?.name).toBe('Dashain');
    });

    it('S2: operator-edited holiday is never clobbered — updates provenance only and returns reconciled="conflict" + proposedChanges', async () => {
      const { store, svc } = buildAtomicInMemoryDdb();
      const canonical2083 = HOLIDAY_SEEDS['PABSON:NPL:2083'].source;

      // Simulate Principal-edited Teej row (affectsStaff: false, version: 4)
      const teejKey = `SCHOOL#${schoolA}#YEAR#ay-2083#HOLIDAY#2026-09-14`;
      store.set(teejKey, {
        tenantId,
        entityKey: teejKey,
        entityType: 'HOLIDAY',
        holidayId: 'hol-teej-2083',
        yearId: 'ay-2083',
        schoolId: schoolA,
        name: 'Haritalika Teej',
        date: '2026-09-14',
        holidayType: 'federal',
        affectsStudents: true,
        affectsStaff: false, // Principal customized: staff still report
        source: { seedId: 'PABSON:NPL:2083', version: '2083.0-provisional', status: 'provisional' },
        createdAt: '2026-01-01T00:00:00Z',
        createdBy: 'seeder',
        updatedAt: '2026-02-01T00:00:00Z',
        updatedBy: 'principal-1',
        version: 4,
      });

      const res = await svc.createHoliday(
        schoolA,
        'ay-2083',
        {
          name: 'Haritalika Teej',
          date: '2026-09-15',
          holidayType: 'federal',
          affectsStudents: true,
          affectsStaff: true,
          source: canonical2083,
        },
        adminCtx,
      );

      expect(res.reconciled).toBe('conflict');
      expect(res.holidayId).toBe('hol-teej-2083');
      // Operator edits preserved!
      expect(res.affectsStaff).toBe(false);
      expect(res.date).toBe('2026-09-14');
      // Provenance updated to canonical confirmed seed
      expect(res.source).toEqual(canonical2083);
      // Proposed changes reported for operator review
      expect(res.proposedChanges).toEqual(
        expect.arrayContaining([
          { field: 'date', currentValue: '2026-09-14', proposedValue: '2026-09-15' },
          { field: 'affectsStaff', currentValue: false, proposedValue: true },
        ]),
      );
      // Old key still holds the operator-edited row; new key was never written
      expect(store.get(teejKey)?.affectsStaff).toBe(false);
      expect(store.has(`SCHOOL#${schoolA}#YEAR#ay-2083#HOLIDAY#2026-09-15`)).toBe(false);
    });
  });

  describe('RO-01a: Academic year rollover (dry-run, BS clamping, apply, concurrency R1, edge cases)', () => {
    function seedBs2083School(store: Map<string, any>, ay2083Id: string) {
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
    }

    it('dryRun lists target year, BS-clamped terms (Poush 30 -> Poush 29), schoolWeek, and bellSchedules with ZERO writes', async () => {
      const { store, ddbMock, auditedMock, svc } = buildAtomicInMemoryDdb();
      const ay2083Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      seedBs2083School(store, ay2083Id);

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
      const expectedTargetYearId = rolloverTargetYearId(schoolA, ay2083Id);
      expect(applied.dryRun).toBe(false);
      expect(applied.alreadyExists).toBe(false);
      expect(applied.targetYear.yearId).toBe(expectedTargetYearId);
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
      // Audit rows emitted for ACADEMIC_YEAR, GRADING_PERIOD, ACADEMIC_SESSION, BELL_SCHEDULE
      const auditedEntities = auditedMock.emit.mock.calls.map((c: any[]) => c[1].targetEntity);
      expect(auditedEntities).toEqual(
        expect.arrayContaining(['ACADEMIC_YEAR', 'GRADING_PERIOD', 'ACADEMIC_SESSION', 'BELL_SCHEDULE']),
      );

      // Idempotent re-run creates ZERO duplicates
      const putCallsBefore = ddbMock.putItem.mock.calls.length;
      const rerun = await svc.rolloverAcademicYear(schoolA, ay2083Id, { dryRun: false }, adminCtx);
      expect(rerun.alreadyExists).toBe(true);
      expect(rerun.targetYear.action).toBe('already_exists');
      expect(rerun.targetYear.yearId).toBe(expectedTargetYearId);
      expect(rerun.summary).toEqual({
        yearCreated: false,
        termsCreated: 0,
        termsExisting: 1,
        bellSchedulesCreated: 0,
        bellSchedulesCarriedForward: 1,
      });
      expect(ddbMock.putItem.mock.calls.length).toBe(putCallsBefore);
    });

    it('R1: concurrent rollover calls deduplicate via deterministic UUIDv5 IDs + conditional puts (1 year, 1 term, 1 session, 1 bell clone)', async () => {
      const { store, svc } = buildAtomicInMemoryDdb({ yieldOnReads: true });
      const ay2083Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      seedBs2083School(store, ay2083Id);

      // Fire two concurrent rollover calls so both read 0 existing target years before either writes
      const [r1, r2] = await Promise.all([
        svc.rolloverAcademicYear(schoolA, ay2083Id, { dryRun: false }, adminCtx),
        svc.rolloverAcademicYear(schoolA, ay2083Id, { dryRun: false }, adminCtx),
      ]);

      const expectedYearId = rolloverTargetYearId(schoolA, ay2083Id);
      const expectedTermId = rolloverTermId(expectedYearId, 3);
      const expectedSessionId = rolloverSessionId(expectedYearId, 3);
      const expectedBellId = rolloverBellScheduleId(expectedYearId, 'bell-bounded');

      expect(r1.targetYear.yearId).toBe(expectedYearId);
      expect(r2.targetYear.yearId).toBe(expectedYearId);
      expect([r1.summary.yearCreated, r2.summary.yearCreated].filter(Boolean)).toHaveLength(1);
      expect([r1.alreadyExists, r2.alreadyExists].sort()).toEqual([false, true]);
      expect(r1.summary.termsCreated + r2.summary.termsCreated).toBe(1);
      expect(r1.summary.bellSchedulesCreated + r2.summary.bellSchedulesCreated).toBe(1);

      const allYears = [...store.values()].filter((v) => v.entityType === 'ACADEMIC_YEAR');
      expect(allYears.filter((y) => y.rolledOverFromYearId === ay2083Id)).toHaveLength(1);

      const targetTerms = [...store.values()].filter(
        (v) => v.entityType === 'TERM' && v.yearId === expectedYearId,
      );
      expect(targetTerms).toHaveLength(1);
      expect(targetTerms[0].termId).toBe(expectedTermId);
      expect(targetTerms[0].academicSessionId).toBe(expectedSessionId);

      const targetSessions = [...store.values()].filter(
        (v) => v.entityType === 'ACADEMIC_SESSION' && v.academicYearId === expectedYearId,
      );
      expect(targetSessions).toHaveLength(1);
      expect(targetSessions[0].academicSessionId).toBe(expectedSessionId);

      const targetBells = [...store.values()].filter(
        (v) => v.entityType === 'BELLSCHEDULE' && v.bellScheduleName === 'Winter Shift',
      );
      expect(targetBells).toHaveLength(2); // original + exactly 1 clone
      expect(targetBells.some((b) => b.bellScheduleId === expectedBellId)).toBe(true);
    });

    it('R1: maps out-of-range BS >= 2090 converter Error to 400 ROLLOVER_DATE_OUT_OF_RANGE', async () => {
      const { store, svc } = buildAtomicInMemoryDdb();
      const ay2090Id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      store.set('SETTINGS#WORKSPACE', { tenantId, entityKey: 'SETTINGS#WORKSPACE', calendarSystem: 'bikram_sambat' });
      store.set(`SCHOOL#${schoolA}#YEAR#${ay2090Id}`, {
        tenantId,
        entityKey: `SCHOOL#${schoolA}#YEAR#${ay2090Id}`,
        entityType: 'ACADEMIC_YEAR',
        yearId: ay2090Id,
        schoolId: schoolA,
        name: 'BS 2090',
        startDate: '2033-04-14',
        endDate: '2034-04-13',
        status: 'active',
        isCurrent: true,
        calendarType: 'annual',
        createdAt: '2033-04-01T00:00:00Z',
        updatedAt: '2033-04-01T00:00:00Z',
      });

      let caught: any;
      try {
        await svc.rolloverAcademicYear(schoolA, ay2090Id, { dryRun: true }, adminCtx);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BadRequestException);
      expect(caught.getResponse().errorCode).toBe('ROLLOVER_DATE_OUT_OF_RANGE');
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
