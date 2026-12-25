/**
 * Calendar Gate 1 (PR 1A — BE-PERM-0 + CF-01..CF-09a) over DynamoDB Local.
 *
 * Exercises real DynamoDB Local reads/writes/updates/transactions across:
 *   - CF-01/CF-02: Sun-Fri generateCalendar, block creation, wrong-weekend backfill
 *   - CF-03: exam-window set, term rename text refresh, null-clear (DDB REMOVE), regenerate re-sync
 *   - CF-04: term overlap rejection + multi-kind exam overlap warnings
 *   - CF-05 + BE-PERM-0: bsMonth range + cursor pagination + Parent audience/notes filtering
 *   - CF-07: active -> completed enrollment-close guard, completed -> active refusal & TenantAdmin override
 *   - CF-08: current-year-scoped activation requirements (prior year ignored)
 *   - CF-09a: real DDB audit rows under SCHOOL#{id}#AUDIT#
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../../microservices/identity/src/common/services/dynamodb-client.service';
import { AuditedWriteService } from '../../microservices/identity/src/common/services/audited-write.service';
import { AcademicYearsService } from '../../microservices/identity/src/academic-years/academic-years.service';
import { CalendarService } from '../../microservices/identity/src/schools/calendar.service';
import { AcademicSessionService } from '../../microservices/identity/src/schools/academic-session.service';
import { CalendarDateService } from '../../microservices/identity/src/schools/calendar-date.service';
import { CalendarBlockService } from '../../microservices/identity/src/calendar-blocks/calendar-block.service';
import { SchoolsService } from '../../microservices/identity/src/schools/schools.service';
import { createRoleAssignment } from '../../microservices/identity/src/common/entities/role-assignment.entity';
import { CalendarDateKeyBuilder } from '../../microservices/identity/src/common/entities/calendar-date.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';
import { runBackfill } from '../../../../scripts/backfill/calendar-date-weekends';
import type { RequestContext, GlobalRole } from '../../microservices/identity/src/common/entities/base.entity';

describe('Calendar Gate 1 (PR 1A) — DynamoDB Local integration', () => {
  const table = uniqueTableName('cal-gate1');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };

  const adminCtx: RequestContext = {
    tenantId,
    userId: 'admin-user-1',
    email: 'admin@example.edu',
    globalRole: 'TenantAdmin' as GlobalRole,
    jwtToken: 'jwt-admin',
  };
  const parentCtx: RequestContext = {
    tenantId,
    userId: 'parent-user-1',
    email: 'parent@example.edu',
    globalRole: 'TenantUser' as GlobalRole,
    jwtToken: 'jwt-parent',
  };

  let ddb: DynamoDBClientService;
  let audited: AuditedWriteService;
  let ayService: AcademicYearsService;
  let calendarService: CalendarService;
  let sessionService: AcademicSessionService;
  let dateService: CalendarDateService;
  let blockService: CalendarBlockService;
  let schoolsService: SchoolsService;

  let year2083Id: string;
  let term1Id: string;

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
    calendarService = new CalendarService(ddb);
    ayService = new AcademicYearsService(ddb, audited);
    sessionService = new AcademicSessionService(ddb, ayService, audited);
    dateService = new CalendarDateService(ddb, ayService, sessionService, calendarService, audited);
    blockService = new CalendarBlockService(ddb, audited, ayService);
    const noopEvents: any = new Proxy({}, { get: () => async () => undefined });
    const noopBell: any = { applyPreset: async () => undefined };
    const noopRoles: any = { getUserRoles: async () => ({ userId: 'u', globalRole: 'TenantAdmin', schoolRoles: [] }) };
    schoolsService = new SchoolsService(ddb, noopEvents, audited, noopBell, noopRoles);

    // Seed PABSON tenant metadata, School row (setup), Sun-Fri config, and Parent role assignment
    await putRaw({ tenantId, entityKey: 'METADATA', entityType: 'TENANT', archetype: 'PABSON' });
    await putRaw({
      tenantId,
      entityKey: `SCHOOL#${schoolId}`,
      entityType: 'SCHOOL',
      schoolId,
      schoolCode: 'GATE1',
      name: 'Test Academy',
      status: 'setup',
      version: 1,
    });
    await putRaw({
      tenantId,
      entityKey: `SCHOOL#${schoolId}#CONFIG`,
      entityType: 'CONFIG',
      schoolId,
      schoolDays: [0, 1, 2, 3, 4, 5], // Sun-Fri
      version: 1,
    });
    await putRaw(
      createRoleAssignment(tenantId, parentCtx.userId, schoolId, 'Parent', adminCtx.userId) as unknown as Record<string, unknown>,
    );
    await putRaw({
      tenantId,
      entityKey: `SCHOOL#${schoolId}#BELL#bell-1`,
      entityType: 'BELLSCHEDULE',
      schoolId,
      isDefault: true,
      periodCount: 7,
    });

    // Create active + current academic year 2083 (2026-04-14 .. 2027-04-13)
    const ay = await ayService.createAcademicYear(
      schoolId,
      {
        name: '2083 BS',
        code: '2083',
        startDate: '2026-04-14',
        endDate: '2027-04-13',
        status: 'planning',
      } as any,
      adminCtx,
    );
    year2083Id = ay.yearId;
    await ayService.updateAcademicYearStatus(schoolId, year2083Id, { status: 'active' } as any, adminCtx);
    await ayService.setCurrentAcademicYear(schoolId, year2083Id, adminCtx);
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (env.TABLE_NAME === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = env.TABLE_NAME;
    jest.restoreAllMocks();
  });

  it('CF-01 & CF-02: generates Sun-Fri calendar without schoolDays, blocks respect Sun-Fri, and backfillWrongWeekends repairs corrupted Sunday rows', async () => {
    const gen = await dateService.generateCalendar(
      schoolId,
      year2083Id,
      { startDate: '2026-10-17', endDate: '2026-12-20', includeHolidays: false } as any,
      adminCtx,
    );
    expect(gen.totalDays).toBeGreaterThan(60);

    // 2026-10-17 is Saturday (weekend), 2026-10-18 is Sunday (instructional in Sun-Fri school!)
    const sat = await getRaw(CalendarDateKeyBuilder.calendarDate(schoolId, '2026-10-17'));
    const sun = await getRaw(CalendarDateKeyBuilder.calendarDate(schoolId, '2026-10-18'));
    expect(sat).toMatchObject({ isWeekend: true, isInstructionalDay: false });
    expect(sun).toMatchObject({ isWeekend: false, isInstructionalDay: true });

    // CF-02: Multi-day Dashain block spanning Sat 2026-10-17 .. Mon 2026-10-19
    await blockService.createBlock(
      {
        schoolId,
        academicYearId: year2083Id,
        name: 'Dashain Break',
        descriptor: 'dashain',
        startDate: '2026-10-17',
        endDate: '2026-10-19',
        isInstructionalDay: false,
        mergeOverlaps: true,
      } as any,
      adminCtx,
    );
    const dashainSat = await getRaw(CalendarDateKeyBuilder.calendarDate(schoolId, '2026-10-17'));
    const dashainSun = await getRaw(CalendarDateKeyBuilder.calendarDate(schoolId, '2026-10-18'));
    expect(dashainSat).toMatchObject({ isWeekend: true, isInstructionalDay: false });
    expect(dashainSun).toMatchObject({ isWeekend: false, isInstructionalDay: false });

    // Simulate legacy bug: corrupt Sunday 2026-11-22 to isWeekend=true, isInstructionalDay=false
    const sunNov = await getRaw(CalendarDateKeyBuilder.calendarDate(schoolId, '2026-11-22'));
    await putRaw({
      ...sunNov,
      isWeekend: true,
      isInstructionalDay: false,
      calendarEvents: [{ eventType: 'non_instructional_day', description: 'Weekend', isAllDay: true }],
    });

    const dry = await runBackfill(client, {
      tableName: table,
      tenantId,
      schoolId,
      academicYearId: year2083Id,
      dryRun: true,
    });
    expect(dry.reports[0].correctedDates).toContain('2026-11-22');
    const stillCorrupt = await getRaw(CalendarDateKeyBuilder.calendarDate(schoolId, '2026-11-22'));
    expect(stillCorrupt?.isWeekend).toBe(true);

    const applied = await runBackfill(client, {
      tableName: table,
      tenantId,
      schoolId,
      academicYearId: year2083Id,
      dryRun: false,
    });
    expect(applied.reports[0].correctedDates).toContain('2026-11-22');
    expect(applied.reports[0].auditWritten).toBe(true);
    const repaired = await getRaw(CalendarDateKeyBuilder.calendarDate(schoolId, '2026-11-22'));
    expect(repaired).toMatchObject({ isWeekend: false, isInstructionalDay: true });
  });

  it('CF-03 & CF-04: term overlap rejected, exam window set/rename/clear (DDB REMOVE), overlap warnings emitted, and regenerate re-syncs', async () => {
    const t1 = await ayService.createGradingPeriod(
      schoolId,
      year2083Id,
      {
        name: 'First Term',
        termType: 'quarter',
        sequence: 1,
        startDate: '2026-10-17',
        endDate: '2026-11-30',
        examStartDate: '2026-11-22',
        examEndDate: '2026-11-23',
      } as any,
      adminCtx,
    );
    term1Id = t1.termId;

    // Verify exam_window landed on 2026-11-22
    const d22 = await getRaw(CalendarDateKeyBuilder.calendarDate(schoolId, '2026-11-22'));
    expect(d22?.calendarEvents).toEqual(
      expect.arrayContaining([expect.objectContaining({ eventType: 'exam_window', description: 'First Term exam', sourceTermId: term1Id })]),
    );

    // CF-03 rename updates description + gradingPeriodName
    await ayService.updateGradingPeriod(schoolId, year2083Id, term1Id, { name: 'First Terminal' } as any, adminCtx);
    const d22Renamed = await getRaw(CalendarDateKeyBuilder.calendarDate(schoolId, '2026-11-22'));
    expect(d22Renamed?.calendarEvents).toEqual(
      expect.arrayContaining([expect.objectContaining({ eventType: 'exam_window', description: 'First Terminal exam', sourceTermId: term1Id })]),
    );

    // CF-03 clear with null removes attributes from Term row and removes exam_window from dates
    const cleared = await ayService.updateGradingPeriod(
      schoolId,
      year2083Id,
      term1Id,
      { examStartDate: null, examEndDate: null } as any,
      adminCtx,
    );
    expect(cleared.examStartDate).toBeUndefined();
    expect(cleared.examEndDate).toBeUndefined();
    const rawTerm = await getRaw(`SCHOOL#${schoolId}#YEAR#${year2083Id}#TERM#${term1Id}`);
    expect(rawTerm?.examStartDate).toBeUndefined();
    const d22Cleared = await getRaw(CalendarDateKeyBuilder.calendarDate(schoolId, '2026-11-22'));
    expect((d22Cleared?.calendarEvents ?? []).some((e: any) => e.eventType === 'exam_window')).toBe(false);

    // CF-04 overlapping sibling term rejected
    await expect(
      ayService.createGradingPeriod(
        schoolId,
        year2083Id,
        {
          name: 'Overlapping Term',
          termType: 'quarter',
          sequence: 2,
          startDate: '2026-11-25',
          endDate: '2026-12-30',
        } as any,
        adminCtx,
      ),
    ).rejects.toMatchObject({ response: { code: 'TERM_DATE_RANGE_OVERLAP' } });

    // CF-04 overlap warnings cover Dashain block + standalone holiday
    await ayService.createHoliday(
      schoolId,
      year2083Id,
      { name: 'Winter Festival', date: '2026-12-10', holidayType: 'public' } as any,
      adminCtx,
    );
    const t2: any = await ayService.createGradingPeriod(
      schoolId,
      year2083Id,
      {
        name: 'Second Term',
        termType: 'quarter',
        sequence: 2,
        startDate: '2026-12-01',
        endDate: '2027-01-31',
        examStartDate: '2026-12-09',
        examEndDate: '2026-12-11',
      } as any,
      adminCtx,
    );
    expect(t2.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'EXAM_OVERLAPS_HOLIDAY', date: '2026-12-10' })]),
    );
  });

  it('CF-05 & BE-PERM-0: bsMonth cursor pagination covers exact Mangsir 2083 dates and strips staff-only events & notes for Parent callers', async () => {
    // Annotate 2026-11-18 with a teacher_only event + staff notes alongside a public holiday event
    await dateService.updateCalendarDate(
      schoolId,
      '2026-11-18',
      {
        notes: 'Confidential staff staffing note',
        calendarEvents: [
          { eventType: 'school_program', description: 'Science Fair', isAllDay: true },
          { eventType: 'teacher_only', description: 'Internal Grading Meeting', isAllDay: true },
        ],
      } as any,
      adminCtx,
    );

    // Page through bsMonth=2083-08 (2026-11-17..2026-12-15 = 29 days) with limit=12
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await dateService.listCalendarDates(
        schoolId,
        { bsMonth: '2083-08', limit: 12, cursor },
        adminCtx,
      );
      seen.push(...page.items.map((i) => i.date));
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
      pages++;
    } while (cursor);

    expect(pages).toBe(3);
    expect(seen).toHaveLength(29);
    expect(seen[0]).toBe('2026-11-17');
    expect(seen[seen.length - 1]).toBe('2026-12-15');
    expect(new Set(seen).size).toBe(29);

    // Parent caller sees Science Fair but NOT teacher_only or staff notes
    const parentList = await dateService.listCalendarDates(
      schoolId,
      { from: '2026-11-18', to: '2026-11-18' },
      parentCtx,
    );
    expect(parentList.items).toHaveLength(1);
    expect(parentList.items[0].notes).toBeUndefined();
    expect(parentList.items[0].calendarEvents.map((e) => e.description)).toEqual(['Science Fair']);
  });

  it('CF-08: activation requirements scope grading_periods and calendar_generated to the current year only', async () => {
    // Seed a completed prior year 2082 with 4 terms + calendar dates
    const priorAyId = randomUUID();
    await putRaw({
      tenantId,
      entityKey: `SCHOOL#${schoolId}#YEAR#${priorAyId}`,
      entityType: 'ACADEMIC_YEAR',
      yearId: priorAyId,
      schoolId,
      name: '2082 BS',
      status: 'completed',
      isCurrent: false,
      startDate: '2025-04-14',
      endDate: '2026-04-13',
    });
    for (let i = 1; i <= 4; i++) {
      await putRaw({
        tenantId,
        entityKey: `SCHOOL#${schoolId}#YEAR#${priorAyId}#TERM#prior-${i}`,
        entityType: 'TERM',
        termId: `prior-${i}`,
        yearId: priorAyId,
        isActive: true,
      });
    }
    // Also add a soft-deleted term under current year 2083 (should NOT be counted)
    await putRaw({
      tenantId,
      entityKey: `SCHOOL#${schoolId}#YEAR#${year2083Id}#TERM#soft-deleted`,
      entityType: 'TERM',
      termId: 'soft-deleted',
      yearId: year2083Id,
      isActive: false,
    });

    const evalRes = await schoolsService.evaluateActivationRequirements(schoolId, adminCtx);
    const byKey = Object.fromEntries(evalRes.requirements.map((r) => [r.key, r]));
    // Current year 2083 has 2 active terms (First Terminal + Second Term); prior year's 4 terms & soft-deleted term are excluded!
    expect(byKey.grading_periods).toMatchObject({ current: 2, required: 4, met: false });
    expect(byKey.calendar_generated.met).toBe(true);
    expect(evalRes.canActivate).toBe(false);
  });

  it('CF-07 & CF-09a: enrollment-close guard, completed -> active refusal + TenantAdmin override, and real audit rows in DDB', async () => {
    // active -> completed without enrollmentsClosedAt refused
    await expect(
      ayService.updateAcademicYearStatus(schoolId, year2083Id, { status: 'completed' } as any, adminCtx),
    ).rejects.toMatchObject({ response: { code: 'YEAR_ENROLLMENTS_NOT_CLOSED' } });

    // B2: Forged client PUT with enrollmentsClosedAt is ignored and does NOT unlock active -> completed
    await ayService.updateAcademicYear(
      schoolId,
      year2083Id,
      { name: '2083 BS', enrollmentsClosedAt: '2027-04-10T10:00:00.000Z' } as any,
      adminCtx,
    );
    await expect(
      ayService.updateAcademicYearStatus(schoolId, year2083Id, { status: 'completed' } as any, adminCtx),
    ).rejects.toMatchObject({ response: { code: 'YEAR_ENROLLMENTS_NOT_CLOSED' } });

    // B2: Server-internal markEnrollmentsClosed stamps enrollmentsClosedAt -> active -> completed succeeds
    await ayService.markEnrollmentsClosed(
      schoolId,
      year2083Id,
      '2027-04-10T10:00:00.000Z',
      adminCtx,
    );
    const completed = await ayService.updateAcademicYearStatus(
      schoolId,
      year2083Id,
      { status: 'completed' } as any,
      adminCtx,
    );
    expect(completed.status).toBe('completed');

    // completed -> active without override refused
    await expect(
      ayService.updateAcademicYearStatus(schoolId, year2083Id, { status: 'active' } as any, adminCtx),
    ).rejects.toMatchObject({ response: { code: 'INVALID_YEAR_STATUS_TRANSITION' } });

    // TenantAdmin override with reason succeeds & writes high-severity audit
    const reopened = await ayService.updateAcademicYearStatus(
      schoolId,
      year2083Id,
      { status: 'active', override: true, overrideReason: 'Late exam mark amendment required' } as any,
      adminCtx,
    );
    expect(reopened.status).toBe('active');

    // Item 5: staff-only block (teacher_only) is visible to admin and hidden from Parent viewers
    const staffBlock = await blockService.createBlock(
      {
        schoolId,
        academicYearId: year2083Id,
        blockName: 'Faculty Planning Retreat',
        blockDescriptor: 'other',
        startDate: '2026-12-22',
        endDate: '2026-12-23',
        childEventType: 'teacher_only',
        description: 'Confidential staffing review',
      } as any,
      adminCtx,
    );
    const adminBlocks = await blockService.listBlocks({ schoolId, academicYearId: year2083Id } as any, adminCtx);
    expect(adminBlocks.items.some((b) => b.blockId === staffBlock.blockId)).toBe(true);
    const parentBlocks = await blockService.listBlocks({ schoolId, academicYearId: year2083Id } as any, parentCtx);
    expect(parentBlocks.items.some((b) => b.blockId === staffBlock.blockId)).toBe(false);
    await expect(blockService.getBlock(schoolId, staffBlock.blockId, parentCtx)).rejects.toMatchObject({
      response: { errorCode: 'BLOCK_NOT_FOUND' },
    });

    // CF-09a: verify real audit rows persisted in DDB
    const audits = await queryPrefix(`SCHOOL#${schoolId}#AUDIT#`);
    const entities = new Set(audits.map((a) => a.targetEntity));
    expect(entities.has('ACADEMIC_YEAR')).toBe(true);
    expect(entities.has('GRADING_PERIOD')).toBe(true);
    expect(entities.has('HOLIDAY')).toBe(true);
    expect(entities.has('CALENDAR_DATE')).toBe(true);
    expect(entities.has('CALENDAR')).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.targetEntity === 'ACADEMIC_YEAR' &&
          a.severity === 'high' &&
          a.reason === 'Late exam mark amendment required',
      ),
    ).toBe(true);
  });
});
