/**
 * ACAD-1.B09 (#1247.1/.2): the attendance overview's classroom completion is
 * the academic year's active classrooms on every page, counted from each
 * classroom's own section attendance. AttendanceService over DynamoDB Local.
 */
import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { attendanceOverviewResponseSchema } from '@aibrains/shared-types';
import { AttendanceService } from '../../microservices/academics/src/attendance/attendance.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { GSIKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('attendance overview classroom completion (DynamoDB Local, ACAD-1.B09)', () => {
  const table = uniqueTableName('attendance-overview');
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const year = randomUUID();
  const date = '2026-11-18';
  const oldTable = process.env.TABLE_NAME;
  const ctx = { tenantId, userId: 'op', email: '', role: 'TenantAdmin', jwtToken: '' };
  const partition = GSIKeyBuilder.schoolScope(tenantId, schoolId);
  const id = (i: number) => `section-${String(i).padStart(3, '0')}`;

  const section = (sectionId: string, academicYearId = year, isActive = true) => ({
    tenantId, entityKey: `SECTION#${schoolId}#${sectionId}`, entityType: 'SECTION', sectionId, schoolId, courseId: 'course-1',
    academicYearId, isActive, sectionNumber: sectionId.slice(-3), courseName: 'Science',
    gsi1pk: partition, gsi1sk: `SECTION#${sectionId}`,
  });
  const roster = (sectionId: string, studentId: string, isActive = true) => ({
    tenantId, entityKey: `SEC_ENROLL#${sectionId}#${studentId}`, sectionId, studentId, isActive,
    gsi1pk: partition, gsi1sk: `SEC_ENROLL#${sectionId}#${studentId}`,
  });
  const mark = (sectionId: string, studentId: string) => ({
    tenantId, entityKey: `SEC_ATTEND#${date}#${sectionId}#${studentId}`, sectionId, studentId, schoolId, date, status: 'present',
    gsi3pk: GSIKeyBuilder.attendanceDate(tenantId, schoolId, date), gsi3sk: `SEC_ATTEND#${sectionId}#${studentId}`,
  });

  const rows = [
    ...Array.from({ length: 230 }, (_, i) => section(id(i))),
    ...Array.from({ length: 230 }, (_, i) => [roster(id(i), `${id(i)}-a`), roster(id(i), `${id(i)}-b`)]).flat(),
    section('other-year', randomUUID()),
    section('closed', year, false),
    roster(id(1), 'dropped', false),
    mark(id(0), `${id(0)}-a`), mark(id(0), `${id(0)}-b`),
    mark(id(1), `${id(1)}-a`),
    mark(id(229), `${id(229)}-a`), mark(id(229), `${id(229)}-b`),
    // A school-day record without a classroom record is not a classroom's register.
    { tenantId, entityKey: `SCH_ATTEND#${date}#${id(2)}-a`, studentId: `${id(2)}-a`, status: 'present',
      gsi3pk: GSIKeyBuilder.attendanceDate(tenantId, schoolId, date), gsi3sk: `SCH_ATTEND#${id(2)}-a` },
    { tenantId, entityKey: `SEC_ATTEND_TAKEN#${date}#${id(229)}`, sectionId: id(229), takenBy: 'teacher-1', takenAt: '2026-11-18T03:00:00.000Z' },
  ];

  const noop = new Proxy({}, { get: () => async () => null }); jest.spyOn(require('@nestjs/common').Logger.prototype, 'warn').mockImplementation((m: unknown) => process.stdout.write('WARNED ' + String(m).slice(0, 300) + '\n'));
  function service(scope: { type: string; schoolId: string; sectionIds?: string[] }) {
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope = {
      resolveScope: async () => scope,
      isSectionInScope: (s: typeof scope, sectionId: string) => s.type === 'school' || !!s.sectionIds?.includes(sectionId),
      filterByStudentScope: (_s: unknown, items: unknown[]) => items,
      isStudentInScope: () => true,
    };
    return new AttendanceService(ddb, noop as never, noop as never, dataScope as never);
  }

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map(Item => ({ PutRequest: { Item } })) } }));
    }
  });

  afterAll(async () => {
    process.env.TABLE_NAME = oldTable;
    await deleteCoreTable(raw, table);
    raw.destroy();
  });

  it('counts every active classroom of the year, past the first 200', async () => {
    const { sectionCompletion } = await service({ type: 'school', schoolId }).getAttendanceOverview(schoolId, year, date, { ...ctx, userId: 'school' });
    expect(sectionCompletion.totalSections).toBe(230);
    expect(sectionCompletion.sections.map((s: { sectionId: string }) => s.sectionId)).not.toContain('other-year');
    expect(sectionCompletion.sections.map((s: { sectionId: string }) => s.sectionId)).not.toContain('closed');
    expect(sectionCompletion.unavailable).toBeUndefined();
  });

  it('counts each classroom from its own records, with who took the register', async () => {
    const { sectionCompletion } = await service({ type: 'school', schoolId }).getAttendanceOverview(schoolId, year, date, { ...ctx, userId: 'records' });
    const byId = new Map(sectionCompletion.sections.map((s: { sectionId: string }) => [s.sectionId, s]));
    expect(byId.get(id(0))).toMatchObject({ studentCount: 2, recordedCount: 2, isComplete: true });
    expect(byId.get(id(1))).toMatchObject({ studentCount: 2, recordedCount: 1, isComplete: false });
    expect(byId.get(id(2))).toMatchObject({ studentCount: 2, recordedCount: 0, isComplete: false });
    expect(byId.get(id(229))).toMatchObject({ recordedCount: 2, isComplete: true, takenBy: 'teacher-1', takenAt: '2026-11-18T03:00:00.000Z' });
    expect(sectionCompletion.sectionsWithAttendance).toBe(2);
  });

  it('the shared-types contract carries the register taker and the unavailable marker', async () => {
    const contract = attendanceOverviewResponseSchema.shape.sectionCompletion;
    const { sectionCompletion } = await service({ type: 'school', schoolId }).getAttendanceOverview(schoolId, year, date, { ...ctx, userId: 'contract' });
    expect(contract.parse(sectionCompletion)).toEqual(sectionCompletion);
    const failed = { totalSections: 0, sectionsWithAttendance: 0, sections: [], unavailable: true };
    expect(contract.parse(failed)).toEqual(failed);
  });

  it('a teacher sees only their own classrooms, including the last in the index', async () => {
    const { sectionCompletion } = await service({ type: 'section', schoolId, sectionIds: [id(1), id(229)] })
      .getAttendanceOverview(schoolId, year, date, { ...ctx, userId: 'teacher' });
    expect(sectionCompletion.sections.map((s: { sectionId: string }) => s.sectionId).sort()).toEqual([id(1), id(229)]);
    expect(sectionCompletion).toMatchObject({ totalSections: 2, sectionsWithAttendance: 1 });
  });

  it('another year has no classrooms here', async () => {
    const { sectionCompletion } = await service({ type: 'school', schoolId }).getAttendanceOverview(schoolId, randomUUID(), date, { ...ctx, userId: 'year' });
    expect(sectionCompletion).toMatchObject({ totalSections: 0, sections: [] });
  });
});
