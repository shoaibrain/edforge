/**
 * ACAD-4.B02 (#1252.2): a classroom's attendance for a date range, grouped by
 * date, over DynamoDB Local with the real section-attendance service. One date
 * holds more records than a query page, so a read that stops after the first
 * page is visible; other classrooms, schools and dates outside the range are
 * not returned.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { SectionAttendanceService } from '../../microservices/academics/src/section-attendance/section-attendance.service';
import { createSectionAttendanceEntity } from '../../microservices/academics/src/common/entities/section-attendance.entity';
import type { RequestContext } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('section attendance for a date range (DynamoDB Local, ACAD-4.B02)', () => {
  const table = uniqueTableName('section-att-range');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const otherSchool = randomUUID();
  const sectionId = randomUUID();
  const otherSection = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const ctx = { tenantId, userId: 'fixture-operator', email: '', jwtToken: 'jwt', role: 'User' } as RequestContext;
  const noop = new Proxy({}, { get: () => async () => undefined });
  const BUSY = 520;
  const students = Array.from({ length: BUSY }, () => randomUUID());
  const hidden = students[0];
  let ddb: DynamoDBClientService;

  const row = (studentId: string, date: string, section = sectionId, school = schoolId, status = 'present') =>
    createSectionAttendanceEntity(tenantId, randomUUID(), studentId, school, section, date, {
      status, parentNotified: false, createdAt: 'now', updatedAt: 'now', createdBy: 'op', updatedBy: 'op', version: 1,
    } as never);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const items = [
      ...students.map((s) => row(s, '2026-11-17')),
      row(students[1], '2026-11-18', sectionId, schoolId, 'absent'),
      row(students[1], '2026-11-18', otherSection),
      row(students[2], '2026-11-18', sectionId, otherSchool),
      row(students[1], '2026-11-16'),
      row(students[1], '2026-11-21'),
    ];
    for (let i = 0; i < items.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) } }));
    }
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
  }, 60_000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  const service = (studentIds?: string[]) => new SectionAttendanceService(ddb, noop as never, noop as never, {
    resolveScope: async () => (studentIds ? { type: 'section', schoolId, sectionIds: [sectionId], studentIds } : { type: 'school', schoolId }),
    isStudentInScope: (scope: { type: string; studentIds?: string[] }, id: string) => scope.type === 'school' || !!scope.studentIds?.includes(id),
  } as never, noop as never, {} as never);

  it('groups every record of the classroom by date, reading past the first page, dates with records only', async () => {
    const result = await service().getSectionAttendanceRange({ sectionId, schoolId, from: '2026-11-17', to: '2026-11-20' }, ctx);

    expect(result).toMatchObject({ sectionId, schoolId, from: '2026-11-17', to: '2026-11-20' });
    expect(result.dates.map((d) => [d.date, d.items.length])).toEqual([['2026-11-17', BUSY], ['2026-11-18', 1]]);
    expect(new Set(result.dates[0].items.map((i) => i.studentId)).size).toBe(BUSY);
    expect(result.dates[1].items[0]).toMatchObject({ studentId: students[1], sectionId, schoolId, status: 'absent', date: '2026-11-18' });
  });

  it('a section-scoped reader sees only their students', async () => {
    const visible = students.filter((s) => s !== hidden);
    const result = await service(visible).getSectionAttendanceRange({ sectionId, schoolId, from: '2026-11-17', to: '2026-11-17' }, ctx);
    expect(result.dates[0].items).toHaveLength(BUSY - 1);
    expect(result.dates[0].items.some((i) => i.studentId === hidden)).toBe(false);
  });

  it('refuses a reversed, too long or malformed range with SECTION_ATTENDANCE_RANGE_INVALID', async () => {
    for (const [from, to] of [['2026-11-20', '2026-11-17'], ['2026-01-01', '2026-03-31'], ['2026-11-17', 'tomorrow']]) {
      await expect(service().getSectionAttendanceRange({ sectionId, schoolId, from, to }, ctx))
        .rejects.toMatchObject({ status: 400, response: { code: 'SECTION_ATTENDANCE_RANGE_INVALID' } });
    }
  });
});
