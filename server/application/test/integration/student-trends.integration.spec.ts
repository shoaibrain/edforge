/**
 * ACAD-5.B03 (#1257.4): batch student trends over DynamoDB Local. One date
 * holds more school attendance rows than one index read (1,000), the call
 * names 1,050 students (the old cap was 50), and `all=true` returns the whole
 * school. Rates follow the school's counting policy (ACAD-1.B10).
 */
import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { attendanceCountingPolicySchema } from '@aibrains/shared-types';
import { AttendanceService } from '../../microservices/academics/src/attendance/attendance.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { GSIKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('student trends without the 50-id cap (DynamoDB Local, ACAD-5.B03)', () => {
  const table = uniqueTableName('student-trends');
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const oldTable = process.env.TABLE_NAME;
  const STUDENTS = 1050;
  const dates = ['2026-11-02', '2026-11-03'];
  const student = (i: number) => `student-${String(i).padStart(4, '0')}`;
  let svc: AttendanceService;

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < STUDENTS; i++) {
      dates.forEach((date, d) => rows.push({
        tenantId, entityKey: `SCH_ATTEND#${date}#${student(i)}`, studentId: student(i), schoolId, date,
        status: i % 10 === 0 && d === 1 ? 'absent' : 'present',
        gsi3pk: GSIKeyBuilder.attendanceDate(tenantId, schoolId, date), gsi3sk: `SCH_ATTEND#${student(i)}`,
      }));
    }
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) } }));
    }
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope = { resolveScope: async () => ({ type: 'school', schoolId }), filterByStudentScope: (_s: unknown, items: unknown[]) => items };
    const resolver = { resolveEffectivePolicy: async () => ({ countingPolicy: attendanceCountingPolicySchema.parse({}) }) };
    svc = new AttendanceService(ddb, {} as never, {} as never, dataScope as never, resolver as never);
  }, 120_000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  it('answers 1,050 named students, reading every page of each date', async () => {
    const ids = Array.from({ length: STUDENTS }, (_, i) => student(i));
    const res = await svc.getStudentTrends(schoolId, ids, dates[0], dates[1], { tenantId, userId: 'u', jwtToken: 'j' } as never);
    expect(Object.keys(res.trends)).toHaveLength(STUDENTS);
    expect(res.trends[student(1049)]).toMatchObject({ totalDays: 2, rate: 100 });
    expect(res.trends[student(1040)]).toMatchObject({ totalDays: 2, absentDays: 1, rate: 50 });
    expect(res.partial).toBeUndefined();
  }, 60_000);

  it('all=true returns the whole school', async () => {
    const res = await svc.getStudentTrends(schoolId, [], dates[0], dates[1], { tenantId, userId: 'u', jwtToken: 'j' } as never, { all: true });
    expect(Object.keys(res.trends)).toHaveLength(STUDENTS);
  }, 60_000);
});
