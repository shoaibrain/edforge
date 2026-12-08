/**
 * ACAD-7.B09 (#1292–#1295): the identity defaults and the calendar-date
 * regeneration over DynamoDB Local. Each flag (default bell schedule, current
 * academic year, default calendar) has one holder across pages, concurrent
 * changes and retries; calendar regeneration reads every page of the year.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../../microservices/identity/src/common/services/dynamodb-client.service';
import { AuditedWriteService } from '../../microservices/identity/src/common/services/audited-write.service';
import { BellScheduleService } from '../../microservices/identity/src/schools/bell-schedule.service';
import { AcademicYearsService } from '../../microservices/identity/src/academic-years/academic-years.service';
import { CalendarService } from '../../microservices/identity/src/schools/calendar.service';
import { CalendarDateService } from '../../microservices/identity/src/schools/calendar-date.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

const id = (n: number, prefix = '00000000') => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

describe('identity single holders and calendar regeneration (DynamoDB Local, ACAD-7.B09)', () => {
  const table = uniqueTableName('identity-holders');
  const tenantId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };
  const ctx = { tenantId, userId: 'op', jwtToken: 'jwt' } as any;
  let ddb: DynamoDBClientService;

  const putAll = async (items: Record<string, unknown>[]) => {
    for (let i = 0; i < items.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) } }));
    }
  };
  const prefixRows = async (prefix: string) => {
    const out: Record<string, any>[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const r = await client.send(new QueryCommand({
        TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        ExpressionAttributeValues: { ':t': tenantId, ':p': prefix }, ExclusiveStartKey,
      }));
      out.push(...(r.Items ?? []));
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return out;
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    jest.spyOn(ddb, 'transactWrite').mockImplementation(async (_c, TransactItems) => { await client.send(new TransactWriteCommand({ TransactItems })); });
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  it('bell schedules: a legacy default past the first 50 is cleared, and concurrent defaults leave exactly one (#1292)', async () => {
    const schoolId = randomUUID();
    const pad = 'x'.repeat(400);
    await putAll(Array.from({ length: 80 }, (_, n) => ({
      tenantId, entityKey: `SCHOOL#${schoolId}#BELL#${id(n)}`, entityType: 'BELLSCHEDULE', bellScheduleId: id(n), schoolId,
      bellScheduleName: `S${n}`, classPeriods: [], isDefault: n === 70 || n === 75, isActive: true, pad,
    })));
    const svc = new BellScheduleService(ddb, { emit: async () => undefined } as never);
    await svc.setDefaultSchedule(schoolId, id(3), ctx);
    let defaults = (await prefixRows(`SCHOOL#${schoolId}#BELL#`)).filter((r) => r.isDefault);
    expect(defaults.map((r) => r.bellScheduleId)).toEqual([id(3)]);

    await Promise.all([10, 11, 12, 13].map((n) => svc.setDefaultSchedule(schoolId, id(n), ctx)));
    defaults = (await prefixRows(`SCHOOL#${schoolId}#BELL#`)).filter((r) => r.isDefault);
    expect(defaults).toHaveLength(1);
    await svc.setDefaultSchedule(schoolId, defaults[0].bellScheduleId, ctx);
    expect((await prefixRows(`SCHOOL#${schoolId}#BELL#`)).filter((r) => r.isDefault)).toHaveLength(1);
  });

  it('academic years: the current year past 20 rows is found, and creation and switching keep one current (#1293)', async () => {
    const schoolId = randomUUID();
    const years = new AcademicYearsService(ddb, new AuditedWriteService(ddb), undefined as any);
    // 30 past years and their terms, then the current year last.
    await putAll(Array.from({ length: 30 }, (_, n) => [
      { tenantId, entityKey: `SCHOOL#${schoolId}#YEAR#${id(n)}`, entityType: 'ACADEMIC_YEAR', yearId: id(n), schoolId, name: `${1990 + n}`,
        startDate: `${1990 + n}-04-01`, endDate: `${1991 + n}-03-01`, status: 'completed', isCurrent: false, version: 1 },
      { tenantId, entityKey: `SCHOOL#${schoolId}#YEAR#${id(n)}#TERM#t`, entityType: 'GRADING_PERIOD', yearId: id(n), schoolId },
    ]).flat());
    await putAll([{ tenantId, entityKey: `SCHOOL#${schoolId}#YEAR#${id(99)}`, entityType: 'ACADEMIC_YEAR', yearId: id(99), schoolId, name: '2026',
      startDate: '2026-04-01', endDate: '2027-03-01', status: 'active', isCurrent: true, version: 1 }]);
    expect((await years.getCurrentAcademicYear(schoolId, ctx)).yearId).toBe(id(99));

    const planned = await years.createAcademicYear(schoolId, { name: '2027', startDate: '2027-04-01', endDate: '2028-03-01' } as any, ctx);
    expect(planned.isCurrent).toBe(false);
    await Promise.all([id(5), id(6), planned.yearId].map((y) => years.setCurrentAcademicYear(schoolId, y, ctx)));
    const current = (await prefixRows(`SCHOOL#${schoolId}#YEAR#`)).filter((r) => r.entityType === 'ACADEMIC_YEAR' && r.isCurrent);
    expect(current).toHaveLength(1);
  });

  it('academic years: a claim right after another leaves one current and bumps both year versions (#1293)', async () => {
    const schoolId = randomUUID();
    const years = new AcademicYearsService(ddb, new AuditedWriteService(ddb), undefined as never);
    const year = (n: number) => ({ tenantId, entityKey: `SCHOOL#${schoolId}#YEAR#${id(n)}`, entityType: 'ACADEMIC_YEAR', yearId: id(n), schoolId,
      name: `${2020 + n}`, startDate: `${2020 + n}-04-01`, endDate: `${2021 + n}-03-01`, status: 'active', isCurrent: false, version: 1 });
    await putAll([year(1), year(2)]);
    await years.setCurrentAcademicYear(schoolId, id(1), ctx);
    await years.setCurrentAcademicYear(schoolId, id(2), ctx);
    const rows = (await prefixRows(`SCHOOL#${schoolId}#YEAR#`)).filter((r) => r.entityType === 'ACADEMIC_YEAR');
    expect(rows.filter((r) => r.isCurrent).map((r) => r.yearId)).toEqual([id(2)]);
    expect(rows.find((r) => r.yearId === id(1))?.version).toBe(3);
    expect(rows.find((r) => r.yearId === id(2))?.version).toBe(2);
  });

  it('calendars: concurrent get-or-create of the default makes one, and a later-page default is reused (#1295)', async () => {
    const schoolId = randomUUID();
    const yearId = randomUUID();
    const calendars = new CalendarService(ddb);
    const made = await Promise.all(Array.from({ length: 4 }, () => calendars.getOrCreateDefaultCalendar(schoolId, yearId, ctx)));
    expect(new Set(made.map((c) => c.calendarId)).size).toBe(1);
    expect((await prefixRows(`SCHOOL#${schoolId}#CALENDAR#`)).filter((r) => r.isDefault)).toHaveLength(1);

    const other = randomUUID();
    await putAll(Array.from({ length: 70 }, (_, n) => ({
      tenantId, entityKey: `SCHOOL#${other}#CALENDAR#${id(n)}`, entityType: 'CALENDAR', calendarId: id(n), schoolId: other,
      academicYearId: yearId, calendarCode: `C${n}`, calendarTypeDescriptor: 'student', isDefault: n === 65,
    })));
    expect((await calendars.getOrCreateDefaultCalendar(other, yearId, ctx)).calendarId).toBe(id(65));
    expect(await prefixRows(`SCHOOL#${other}#CALENDAR#`)).toHaveLength(70);
  });

  describe('parallel claims answer 2xx or 409 SINGLE_HOLDER_CONTENDED, never another error (ACAD-QA-2)', () => {
    const N = 6;
    const settle = async (calls: Array<() => Promise<unknown>>) => {
      const results = await Promise.allSettled(calls.map((c) => c()));
      for (const r of results) {
        if (r.status === 'rejected') expect(r.reason).toMatchObject({ status: 409, response: { code: 'SINGLE_HOLDER_CONTENDED' } });
      }
      expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    };
    const expectOneHolder = async (schoolId: string, prefix: string, flag: 'isDefault' | 'isCurrent', lockKey: string) => {
      const rows = await prefixRows(prefix);
      expect(rows.filter((r) => r.entityType === 'SINGLE_HOLDER')).toEqual([]);
      const holders = rows.filter((r) => r[flag] === true);
      expect(holders).toHaveLength(1);
      const locks = (await prefixRows(`SCHOOL#${schoolId}#HOLDER#`)).filter((r) => r.entityKey === lockKey);
      expect(locks.map((r) => r.holderKey)).toEqual([holders[0].entityKey]);
      return holders[0];
    };

    it('bell schedule set-default', async () => {
      const schoolId = randomUUID();
      await putAll(Array.from({ length: N }, (_, n) => ({
        tenantId, entityKey: `SCHOOL#${schoolId}#BELL#${id(n)}`, entityType: 'BELLSCHEDULE', bellScheduleId: id(n), schoolId,
        bellScheduleName: `S${n}`, classPeriods: [], isDefault: n === 0, isActive: true,
      })));
      const svc = new BellScheduleService(ddb, { emit: async () => undefined } as never);
      await settle(Array.from({ length: N }, (_, n) => () => svc.setDefaultSchedule(schoolId, id(n), ctx)));
      await expectOneHolder(schoolId, `SCHOOL#${schoolId}#BELL#`, 'isDefault', `SCHOOL#${schoolId}#HOLDER#BELL_DEFAULT`);
      const listed = await svc.listBellSchedules(schoolId, ctx);
      expect(listed.items).toHaveLength(N);
      expect(listed.items.filter((s) => s.isDefault)).toHaveLength(1);
    });

    it('academic year set-current', async () => {
      const schoolId = randomUUID();
      const years = new AcademicYearsService(ddb, new AuditedWriteService(ddb), undefined as never);
      await putAll(Array.from({ length: N }, (_, n) => ({
        tenantId, entityKey: `SCHOOL#${schoolId}#YEAR#${id(n)}`, entityType: 'ACADEMIC_YEAR', yearId: id(n), schoolId, name: `${2020 + n}`,
        startDate: `${2020 + n}-04-01`, endDate: `${2021 + n}-03-01`, status: 'active', isCurrent: n === 0, version: 1,
      })));
      await settle(Array.from({ length: N }, (_, n) => () => years.setCurrentAcademicYear(schoolId, id(n), ctx)));
      await expectOneHolder(schoolId, `SCHOOL#${schoolId}#YEAR#`, 'isCurrent', `SCHOOL#${schoolId}#HOLDER#CURRENT_YEAR`);
      const listed = await years.listAcademicYears(schoolId, ctx);
      expect(listed.items).toHaveLength(N);
      expect(listed.items.filter((y) => y.isCurrent)).toHaveLength(1);
    });

    it('calendar default', async () => {
      const schoolId = randomUUID();
      const yearId = randomUUID();
      const calendars = new CalendarService(ddb);
      await putAll(Array.from({ length: N }, (_, n) => ({
        tenantId, entityKey: `SCHOOL#${schoolId}#CALENDAR#${id(n)}`, entityType: 'CALENDAR', calendarId: id(n), schoolId,
        academicYearId: yearId, calendarCode: `C${n}`, calendarTypeDescriptor: 'student', isDefault: n === 0, version: 1,
      })));
      await settle(Array.from({ length: N }, (_, n) => () => calendars.updateCalendar(schoolId, id(n), { isDefault: true } as never, ctx)));
      await expectOneHolder(schoolId, `SCHOOL#${schoolId}#CALENDAR#`, 'isDefault', `SCHOOL#${schoolId}#HOLDER#CALENDAR_DEFAULT#${yearId}`);
      const listed = await calendars.listCalendars(schoolId, ctx);
      expect(listed.items).toHaveLength(N);
      expect(listed.items.filter((c) => c.isDefault)).toHaveLength(1);
    });
  });

  it('calendar dates: merge keeps a later-page override, and deleting a year covers all of it and spares the next (#1294)', async () => {
    const schoolId = randomUUID();
    const [yearA, yearB] = [randomUUID(), randomUUID()];
    const date = (n: number, yearId: string, by = 'SYSTEM') => ({
      tenantId, entityKey: `SCHOOL#${schoolId}#DATE#${addDays('2025-01-01', n)}`, entityType: 'CALENDARDATE', schoolId,
      date: addDays('2025-01-01', n), academicYearId: yearId, isInstructionalDay: true, createdBy: 'SYSTEM', updatedBy: by,
    });
    await putAll([
      ...Array.from({ length: 450 }, (_, n) => date(n, yearA, n === 440 ? 'op' : 'SYSTEM')),
      ...Array.from({ length: 30 }, (_, n) => date(450 + n, yearB)),
    ]);
    const dates = new CalendarDateService(ddb, {} as any, {} as any, {} as any, new AuditedWriteService(ddb)) as any;
    const parts = await dates.partitionCalendarDatesForMerge(schoolId, yearA, ctx);
    expect(parts.systemRowKeys).toHaveLength(449);
    expect([...parts.preservedDates]).toEqual([addDays('2025-01-01', 440)]);

    expect(await dates.deleteCalendarDatesForYear(schoolId, yearA, ctx)).toEqual({ deleted: 450 });
    const left = await prefixRows(`SCHOOL#${schoolId}#DATE#`);
    expect(left).toHaveLength(30);
    expect(left.every((r) => r.academicYearId === yearB)).toBe(true);
  });
});
