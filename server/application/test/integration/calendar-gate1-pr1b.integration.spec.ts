/**
 * Calendar Gate 1 PR 1B (SEED-01 + RO-01a) over DynamoDB Local.
 *
 * Exercises real DynamoDB Local reads/writes across:
 *   - SEED-01: provisional BS 2084 holiday import -> confirmed re-import
 *     (in-place confirmation + lunar date move with old key deletion and
 *     `movedFrom`), CalendarBlock provenance, and real audit rows.
 *   - RO-01a: BS 2083 -> BS 2084 rollover dryRun (zero writes), apply
 *     (planning year, isCurrent=false, active terms + paired AcademicSessions,
 *     Poush 30 -> Poush 29 month-end clamping, Sun-Fri schoolWeek preserved,
 *     open-ended bell schedule carry-forward + year-bounded clone), and
 *     idempotent re-run (zero duplicates).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { bsToGregorian, resolveHolidaySeed } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../microservices/identity/src/common/services/dynamodb-client.service';
import { AuditedWriteService } from '../../microservices/identity/src/common/services/audited-write.service';
import { AcademicYearsService } from '../../microservices/identity/src/academic-years/academic-years.service';
import { AcademicSessionService } from '../../microservices/identity/src/schools/academic-session.service';
import { CalendarBlockService } from '../../microservices/identity/src/calendar-blocks/calendar-block.service';
import { createBellScheduleEntity } from '../../microservices/identity/src/common/entities/bell-schedule.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';
import type { RequestContext, GlobalRole } from '../../microservices/identity/src/common/entities/base.entity';

describe('Calendar Gate 1 PR 1B (SEED-01 + RO-01a) — DynamoDB Local integration', () => {
  const table = uniqueTableName('cal-gate1-1b');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };

  const adminCtx: RequestContext = {
    tenantId,
    userId: 'admin-user-1b',
    email: 'admin@example.edu',
    globalRole: 'TenantAdmin' as GlobalRole,
    jwtToken: 'jwt-admin',
  };

  let ddb: DynamoDBClientService;
  let audited: AuditedWriteService;
  let ayService: AcademicYearsService;
  let sessionService: AcademicSessionService;
  let blockService: CalendarBlockService;

  let year2083Id: string;
  let year2084Id: string;

  const putRaw = (Item: Record<string, unknown>) =>
    client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(Item)) }));
  const getRaw = async (entityKey: string) =>
    (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item;
  const queryPrefix = async (prefix: string) =>
    (
      await client.send(
        new QueryCommand({
          TableName: table,
          KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
          ExpressionAttributeValues: { ':t': tenantId, ':p': prefix },
        }),
      )
    ).Items ?? [];

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    }

    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(client);

    audited = new AuditedWriteService(ddb);
    // Wire AcademicYearsService <-> AcademicSessionService just like IdentityModule DI
    ayService = new AcademicYearsService(ddb, audited);
    sessionService = new AcademicSessionService(ddb, ayService, audited);
    (ayService as any).academicSessionService = sessionService;
    blockService = new CalendarBlockService(ddb, audited, ayService);

    await putRaw({ tenantId, entityKey: 'METADATA', entityType: 'TENANT', archetype: 'PABSON' });
    await putRaw({
      tenantId,
      entityKey: 'SETTINGS#WORKSPACE',
      entityType: 'WORKSPACE_SETTINGS',
      calendarSystem: 'bikram_sambat',
    });
    await putRaw({
      tenantId,
      entityKey: `SCHOOL#${schoolId}#CONFIG`,
      entityType: 'CONFIG',
      schoolId,
      schoolDays: [0, 1, 2, 3, 4, 5], // Sun-Fri
    });

    // Seed BS 2083 active academic year + 3 active terms (Term 3 ends on BS 2083 Poush 30)
    const ay2083 = await ayService.createAcademicYear(
      schoolId,
      {
        name: 'BS 2083',
        shortName: '2083',
        startDate: '2026-04-14',
        endDate: '2027-04-13',
        startDateBS: '2083/01/01',
        endDateBS: '2083/12/30',
        calendarType: 'annual',
        setAsCurrent: true,
      },
      adminCtx,
    );
    year2083Id = ay2083.yearId;

    await ayService.createGradingPeriod(
      schoolId,
      year2083Id,
      {
        name: 'First Terminal',
        shortName: 'T1',
        termType: 'quarter',
        sequence: 1,
        startDate: bsToGregorian(2083, 1, 1),
        endDate: bsToGregorian(2083, 3, 32), // Ashadh 32, 2083 (last day of Ashadh)
      },
      adminCtx,
    );
    await ayService.createGradingPeriod(
      schoolId,
      year2083Id,
      {
        name: 'Second Terminal',
        shortName: 'T2',
        termType: 'quarter',
        sequence: 2,
        startDate: bsToGregorian(2083, 4, 1),
        endDate: bsToGregorian(2083, 6, 30),
      },
      adminCtx,
    );
    await ayService.createGradingPeriod(
      schoolId,
      year2083Id,
      {
        name: 'Third Terminal',
        shortName: 'T3',
        termType: 'quarter',
        sequence: 3,
        startDate: bsToGregorian(2083, 7, 1),
        endDate: bsToGregorian(2083, 9, 30), // Poush 30, 2083 -> rolls over to Poush 29, 2084!
        examStartDate: '2027-01-05',
        examEndDate: '2027-01-12',
      },
      adminCtx,
    );

    // Seed an open-ended bell schedule and a year-bounded winter bell schedule
    const openBell = createBellScheduleEntity(tenantId, schoolId, randomUUID(), {
      bellScheduleName: 'Regular Bell',
      dayType: 'regular',
      classPeriods: [],
      totalInstructionalTime: 300,
      effectiveDate: '2026-04-14',
      isDefault: true,
      isActive: true,
      createdAt: '2026-04-01T00:00:00Z',
      createdBy: adminCtx.userId,
      updatedAt: '2026-04-01T00:00:00Z',
      updatedBy: adminCtx.userId,
      version: 1,
    });
    const winterBell = createBellScheduleEntity(tenantId, schoolId, randomUUID(), {
      bellScheduleName: 'Winter Bell',
      dayType: 'special',
      classPeriods: [],
      totalInstructionalTime: 270,
      effectiveDate: '2026-11-16',
      endDate: '2027-02-12',
      isDefault: false,
      isActive: true,
      createdAt: '2026-04-01T00:00:00Z',
      createdBy: adminCtx.userId,
      updatedAt: '2026-04-01T00:00:00Z',
      updatedBy: adminCtx.userId,
      version: 1,
    });
    await putRaw(openBell as unknown as Record<string, unknown>);
    await putRaw(winterBell as unknown as Record<string, unknown>);
  }, 60_000);

  afterAll(async () => {
    process.env.TABLE_NAME = env.TABLE_NAME;
    await deleteCoreTable(raw, table);
    jest.restoreAllMocks();
  });

  it('RO-01a: dry-run previews BS 2084 rollover with Poush 30 -> Poush 29 clamping and writes nothing to DDB', async () => {
    const yearsBefore = (await queryPrefix(`SCHOOL#${schoolId}#YEAR#`)).filter(
      (i) => i.entityType === 'ACADEMIC_YEAR',
    );
    expect(yearsBefore).toHaveLength(1);

    const preview = await ayService.rolloverAcademicYear(
      schoolId,
      year2083Id,
      { dryRun: true },
      adminCtx,
    );

    expect(preview.dryRun).toBe(true);
    expect(preview.alreadyExists).toBe(false);
    expect(preview.calendarSystem).toBe('bikram_sambat');
    expect(preview.targetYear).toMatchObject({
      action: 'create',
      name: 'BS 2084',
      startDate: '2027-04-14',
      endDate: '2028-04-12',
      startDateBS: '2084/01/01',
      endDateBS: '2084/12/30',
      status: 'planning',
      isCurrent: false,
    });

    const t3 = preview.terms.find((t) => t.sequence === 3)!;
    expect(t3.sourceEndDate).toBe(bsToGregorian(2083, 9, 30)); // 2027-01-14
    expect(t3.endDate).toBe(bsToGregorian(2084, 9, 29));       // 2028-01-13
    expect(t3.endDateBS).toBe('2084/09/29');
    expect(t3.clamped).toBe(true);
    expect(t3.monthEndPreserved).toBe(true);

    expect(preview.schoolWeek.schoolDays).toEqual([
      'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday',
    ]);

    // Verify zero writes occurred in DDB
    const yearsAfter = (await queryPrefix(`SCHOOL#${schoolId}#YEAR#`)).filter(
      (i) => i.entityType === 'ACADEMIC_YEAR',
    );
    expect(yearsAfter).toHaveLength(1);
  });

  it('RO-01a + R1: concurrent apply creates strictly 1 BS 2084 year + 3 paired terms/sessions + 1 cloned bell with deterministic IDs, and re-run is idempotent', async () => {
    // Fire two concurrent rollover calls against real DynamoDB Local
    const [r1, r2] = await Promise.all([
      ayService.rolloverAcademicYear(schoolId, year2083Id, { dryRun: false }, adminCtx),
      ayService.rolloverAcademicYear(schoolId, year2083Id, { dryRun: false }, adminCtx),
    ]);

    expect(r1.dryRun).toBe(false);
    expect(r2.dryRun).toBe(false);
    expect(r1.targetYear.yearId).toBeDefined();
    expect(r1.targetYear.yearId).toBe(r2.targetYear.yearId);
    expect([r1.summary.yearCreated, r2.summary.yearCreated].filter(Boolean)).toHaveLength(1);
    expect([r1.alreadyExists, r2.alreadyExists].sort()).toEqual([false, true]);
    expect(r1.summary.termsCreated + r2.summary.termsCreated).toBe(3);
    expect(r1.summary.bellSchedulesCreated + r2.summary.bellSchedulesCreated).toBe(1);
    year2084Id = r1.targetYear.yearId!;

    // Real DDB verification: strictly 1 rolled-over BS 2084 year row
    const allYears = (await queryPrefix(`SCHOOL#${schoolId}#YEAR#`)).filter(
      (i) => i.entityType === 'ACADEMIC_YEAR',
    );
    expect(allYears.filter((y) => y.rolledOverFromYearId === year2083Id)).toHaveLength(1);

    const ay2084Row = await getRaw(`SCHOOL#${schoolId}#YEAR#${year2084Id}`);
    expect(ay2084Row).toMatchObject({
      status: 'planning',
      isCurrent: false,
      rolledOverFromYearId: year2083Id,
      startDate: '2027-04-14',
      endDate: '2028-04-12',
    });

    // Real DDB verification: strictly 3 terms + strictly 3 paired AcademicSessions for BS 2084
    const terms2084 = await ayService.listGradingPeriods(schoolId, year2084Id, adminCtx);
    expect(terms2084.items).toHaveLength(3);
    const t3 = terms2084.items.find((t) => t.sequence === 3)!;
    expect(t3.endDate).toBe(bsToGregorian(2084, 9, 29));
    expect(t3.examStartDate).toBeUndefined();
    expect(t3.academicSessionId).toBeDefined();

    const sessions2084 = (await queryPrefix(`SCHOOL#${schoolId}#ACADSESSION#`)).filter(
      (s) => s.academicYearId === year2084Id,
    );
    expect(sessions2084).toHaveLength(3);

    // Strictly 3 bell schedules total (1 open + 1 original winter + strictly 1 cloned winter bell)
    const bells = await queryPrefix(`SCHOOL#${schoolId}#BELL#`);
    expect(bells).toHaveLength(3);
    expect(bells.filter((b) => b.bellScheduleName === 'Winter Bell')).toHaveLength(2);

    // Sequential idempotent re-run creates zero duplicates
    const rerun = await ayService.rolloverAcademicYear(
      schoolId,
      year2083Id,
      { dryRun: false },
      adminCtx,
    );
    expect(rerun.alreadyExists).toBe(true);
    expect(rerun.targetYear.yearId).toBe(year2084Id);
    expect(rerun.summary).toEqual({
      yearCreated: false,
      termsCreated: 0,
      termsExisting: 3,
      bellSchedulesCreated: 0,
      bellSchedulesCarriedForward: 1,
    });
  });

  it('SEED-01 + S1 + S2: server-verified provenance, atomic TransactWrite moves & 409 collisions, and operator-edit conflict preservation in real DDB', async () => {
    const resolved2084 = resolveHolidaySeed('PABSON', 'NPL', 2084);
    expect(resolved2084.appliedFallback).toBe('exact');
    expect(resolved2084.seed?.source.status).toBe('provisional');
    const seed2084 = resolved2084.seed!;
    const seed2083 = resolveHolidaySeed('PABSON', 'NPL', 2083).seed!;

    // S2: forged confirmed provenance on provisional 2084 is rejected with 400 on holiday & block
    await expect(
      ayService.createHoliday(
        schoolId,
        year2084Id,
        {
          name: 'Buddha Jayanti',
          date: '2027-05-20',
          holidayType: 'federal',
          source: { seedId: 'PABSON:NPL:2084', version: '2084.1', status: 'confirmed' },
        },
        adminCtx,
      ),
    ).rejects.toMatchObject({ status: 400 });

    // Import provisional Dashain block into BS 2084 with canonical provisional source
    const dashain = seed2084.blocks.find((b) => b.name === 'Dashain')!;
    const block = await blockService.createBlock(
      {
        schoolId,
        academicYearId: year2084Id,
        blockName: dashain.name,
        blockDescriptor: 'religious_festival',
        startDate: dashain.startDate,
        endDate: dashain.endDate,
        childEventType: 'break',
        source: seed2084.source,
      },
      adminCtx,
    );
    expect(block.source).toEqual(seed2084.source);
    const firstDashainDate = await getRaw(`SCHOOL#${schoolId}#DATE#${dashain.startDate}`);
    expect((firstDashainDate as any)?.calendarEvents?.[0]?.source).toEqual(seed2084.source);

    // S1: atomic holiday move + collision protection on real DynamoDB Local
    const buddha = seed2084.singleDay.find((h) => h.name === 'Buddha Jayanti')!;
    const provisionalHoliday = await ayService.createHoliday(
      schoolId,
      year2084Id,
      {
        name: buddha.name,
        date: buddha.date,
        holidayType: 'federal',
        source: seed2084.source,
      },
      adminCtx,
    );
    expect(provisionalHoliday.source?.status).toBe('provisional');
    expect(provisionalHoliday.reconciled).toBe('created');

    // Create an operator custom holiday on 2027-05-21
    const foundationDay = await ayService.createHoliday(
      schoolId,
      year2084Id,
      {
        name: 'School Foundation Day',
        date: '2027-05-21',
        holidayType: 'school',
      },
      adminCtx,
    );

    // Attempt to move Buddha Jayanti onto 2027-05-21 -> real DDB TransactWrite cancels -> 409 HOLIDAY_DATE_CONFLICT
    let collisionErr: any;
    try {
      await ayService.createHoliday(
        schoolId,
        year2084Id,
        {
          name: buddha.name,
          date: '2027-05-21',
          holidayType: 'federal',
          source: seed2084.source,
        },
        adminCtx,
      );
    } catch (err) {
      collisionErr = err;
    }
    expect(collisionErr?.status).toBe(409);
    expect(collisionErr?.getResponse?.().errorCode).toBe('HOLIDAY_DATE_CONFLICT');
    expect(collisionErr?.getResponse?.().details?.conflictingHoliday?.holidayId).toBe(foundationDay.holidayId);
    // Both rows remain untouched in real DDB
    expect((await getRaw(`SCHOOL#${schoolId}#YEAR#${year2084Id}#HOLIDAY#${buddha.date}`))?.name).toBe(buddha.name);
    expect((await getRaw(`SCHOOL#${schoolId}#YEAR#${year2084Id}#HOLIDAY#2027-05-21`))?.name).toBe('School Foundation Day');

    // Move Buddha Jayanti onto a free date (2027-05-22) -> succeeds atomically
    const movedHoliday = await ayService.createHoliday(
      schoolId,
      year2084Id,
      {
        name: buddha.name,
        date: '2027-05-22',
        holidayType: 'federal',
        source: seed2084.source,
      },
      adminCtx,
    );
    expect(movedHoliday.holidayId).toBe(provisionalHoliday.holidayId);
    expect(movedHoliday.reconciled).toBe('moved');
    expect(movedHoliday.movedFrom).toEqual({ date: buddha.date });
    expect(await getRaw(`SCHOOL#${schoolId}#YEAR#${year2084Id}#HOLIDAY#${buddha.date}`)).toBeUndefined();
    expect(await getRaw(`SCHOOL#${schoolId}#YEAR#${year2084Id}#HOLIDAY#2027-05-22`)).toBeDefined();

    // S2: operator-edited holiday is never clobbered on provisional -> confirmed re-import (BS 2083)
    const teejKey = `SCHOOL#${schoolId}#YEAR#${year2083Id}#HOLIDAY#2026-09-14`;
    await putRaw({
      tenantId,
      entityKey: teejKey,
      entityType: 'HOLIDAY',
      holidayId: 'hol-teej-edited',
      yearId: year2083Id,
      schoolId,
      name: 'Haritalika Teej',
      date: '2026-09-14',
      holidayType: 'federal',
      affectsStudents: true,
      affectsStaff: false,
      source: { seedId: 'PABSON:NPL:2083', version: '2083.0-provisional', status: 'provisional' },
      createdAt: '2026-01-01T00:00:00Z',
      createdBy: 'seeder',
      updatedAt: '2026-02-01T00:00:00Z',
      updatedBy: 'principal-1',
      version: 4,
    });

    const conflictResult = await ayService.createHoliday(
      schoolId,
      year2083Id,
      {
        name: 'Haritalika Teej',
        date: '2026-09-15',
        holidayType: 'federal',
        affectsStudents: true,
        affectsStaff: true,
        source: seed2083.source,
      },
      adminCtx,
    );
    expect(conflictResult.reconciled).toBe('conflict');
    expect(conflictResult.affectsStaff).toBe(false);
    expect(conflictResult.date).toBe('2026-09-14');
    expect(conflictResult.source).toEqual(seed2083.source);
    expect(conflictResult.proposedChanges).toEqual(
      expect.arrayContaining([
        { field: 'date', currentValue: '2026-09-14', proposedValue: '2026-09-15' },
        { field: 'affectsStaff', currentValue: false, proposedValue: true },
      ]),
    );
    const teejAfter = await getRaw(teejKey);
    expect(teejAfter?.affectsStaff).toBe(false);
    expect(teejAfter?.source).toEqual(seed2083.source);
    expect(await getRaw(`SCHOOL#${schoolId}#YEAR#${year2083Id}#HOLIDAY#2026-09-15`)).toBeUndefined();

    // Real DDB audit rows exist for ACADEMIC_YEAR, GRADING_PERIOD, BELL_SCHEDULE, HOLIDAY, CALENDAR_BLOCK
    const audits = await queryPrefix(`SCHOOL#${schoolId}#AUDIT#`);
    const targetEntities = new Set(audits.map((a) => a.targetEntity));
    expect(targetEntities.has('ACADEMIC_YEAR')).toBe(true);
    expect(targetEntities.has('GRADING_PERIOD')).toBe(true);
    expect(targetEntities.has('BELL_SCHEDULE')).toBe(true);
    expect(targetEntities.has('HOLIDAY')).toBe(true);
    expect(targetEntities.has('CALENDAR_BLOCK')).toBe(true);
  });
});
