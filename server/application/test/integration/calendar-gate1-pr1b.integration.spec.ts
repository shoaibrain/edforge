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
        endDate: '2027-04-14',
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
      startDate: '2027-04-15',
      endDate: '2028-04-13',
      startDateBS: '2084/01/01',
      endDateBS: '2084/12/30',
      status: 'planning',
      isCurrent: false,
    });

    const t3 = preview.terms.find((t) => t.sequence === 3)!;
    expect(t3.sourceEndDate).toBe(bsToGregorian(2083, 9, 30)); // 2027-01-14
    expect(t3.endDate).toBe(bsToGregorian(2084, 9, 29));       // 2028-01-14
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

  it('RO-01a: apply creates BS 2084 planning year + 3 paired terms + cloned winter bell, and re-run is idempotent', async () => {
    const applied = await ayService.rolloverAcademicYear(
      schoolId,
      year2083Id,
      { dryRun: false },
      adminCtx,
    );

    expect(applied.dryRun).toBe(false);
    expect(applied.alreadyExists).toBe(false);
    expect(applied.summary).toEqual({
      yearCreated: true,
      termsCreated: 3,
      termsExisting: 0,
      bellSchedulesCreated: 1,
      bellSchedulesCarriedForward: 1,
    });
    year2084Id = applied.targetYear.yearId!;

    // Real DDB verification: BS 2084 year row
    const ay2084Row = await getRaw(`SCHOOL#${schoolId}#YEAR#${year2084Id}`);
    expect(ay2084Row).toMatchObject({
      status: 'planning',
      isCurrent: false,
      rolledOverFromYearId: year2083Id,
      startDate: '2027-04-15',
      endDate: '2028-04-13',
    });

    // Real DDB verification: 3 terms created with paired AcademicSessions and NO stale exam dates
    const terms2084 = await ayService.listGradingPeriods(schoolId, year2084Id, adminCtx);
    expect(terms2084.items).toHaveLength(3);
    const t3 = terms2084.items.find((t) => t.sequence === 3)!;
    expect(t3.endDate).toBe(bsToGregorian(2084, 9, 29));
    expect(t3.examStartDate).toBeUndefined();
    expect(t3.academicSessionId).toBeDefined();

    // Idempotent second run creates zero duplicates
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

    const allTermsAfterRerun = await ayService.listGradingPeriods(schoolId, year2084Id, adminCtx);
    expect(allTermsAfterRerun.items).toHaveLength(3);
  });

  it('SEED-01: provisional BS 2084 holiday + block persist provenance and confirmed re-import reconciles moved dates in DDB', async () => {
    const resolved = resolveHolidaySeed('PABSON', 'NPL', 2084);
    expect(resolved.appliedFallback).toBe('exact');
    expect(resolved.seed?.source.status).toBe('provisional');
    const seed2084 = resolved.seed!;

    // Import provisional Dashain block into BS 2084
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

    // Import provisional Buddha Jayanti holiday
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

    // Re-import confirmed Buddha Jayanti shifted by +1 day
    const movedHoliday = await ayService.createHoliday(
      schoolId,
      year2084Id,
      {
        name: buddha.name,
        date: '2027-05-21',
        holidayType: 'federal',
        source: { seedId: 'PABSON:NPL:2084', version: '2084.1', status: 'confirmed' },
      },
      adminCtx,
    );
    expect(movedHoliday.holidayId).toBe(provisionalHoliday.holidayId);
    expect(movedHoliday.reconciled).toBe('moved');
    expect(movedHoliday.movedFrom).toEqual({ date: buddha.date });
    expect(movedHoliday.source?.status).toBe('confirmed');

    // Real DDB: old date key removed, new date key present, listHolidays has only 1 entry
    expect(await getRaw(`SCHOOL#${schoolId}#YEAR#${year2084Id}#HOLIDAY#${buddha.date}`)).toBeUndefined();
    expect(await getRaw(`SCHOOL#${schoolId}#YEAR#${year2084Id}#HOLIDAY#2027-05-21`)).toBeDefined();
    const listed = await ayService.listHolidays(schoolId, year2084Id, adminCtx);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0].source?.status).toBe('confirmed');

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
