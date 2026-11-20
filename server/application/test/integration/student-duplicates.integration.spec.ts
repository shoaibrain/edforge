/**
 * ACAD-5.B05 (#1258.2, #1258.3): the duplicate check and the candidates read
 * over DynamoDB Local. The leaver who matches sits past the first 1,000-row
 * roster read; their exit year comes from their enrollment at the school.
 * The candidates read groups the re-admission and leaves twins alone.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { StudentsService } from '../../microservices/academics/src/students/students.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('duplicate check and candidates (DynamoDB Local, ACAD-5.B05)', () => {
  const table = uniqueTableName('student-duplicates');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const year = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const ctx = { tenantId, userId: 'fixture-admin', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
  let svc: StudentsService;
  const ids = { leaver: '', returning: '', twinA: '', twinB: '' };

  const student = (first: string, last: string, dob: string, status: string, phone?: string, id = randomUUID()) =>
    createStudentEntity(tenantId, id, schoolId, {
      schoolId, firstName: first, lastName: last, studentNumber: `SN-${id.slice(0, 6)}`, status, currentGradeLevel: '5', dateOfBirth: dob, gender: 'F',
      guardians: phone ? [{ guardianId: randomUUID(), firstName: 'G', lastName: last, relationship: 'mother', phone }] : [],
      createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1,
    } as any);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const rows: any[] = Array.from({ length: 1100 }, (_, i) => student(`Filler${i}`, `Family${i}`, new Date(Date.UTC(2005, 0, 1 + i)).toISOString().slice(0, 10), 'active'));
    const leaver = student('Zara', 'Adhikari', '2015-02-03', 'withdrawn', '9801234567', 'ffffffff-0000-4000-8000-000000000001');
    const returning = student('Zara', 'Adhikari', '2015-02-03', 'pending');
    const twinA = student('Ram', 'Rai', '2016-05-05', 'active', '9803333333');
    const twinB = student('Laxman', 'Rai', '2016-05-05', 'active', '9803333333');
    Object.assign(ids, { leaver: leaver.studentId, returning: returning.studentId, twinA: twinA.studentId, twinB: twinB.studentId });
    rows.push(leaver, returning, twinA, twinB);
    rows.push(createEnrollmentEntity(tenantId, randomUUID(), leaver.studentId, schoolId, year, {
      gradeLevel: '4', status: 'withdrawn', entryDate: '2024-04-14', exitWithdrawDate: '2025-07-15', createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1,
    } as any));
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    }
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    svc = new (StudentsService as any)(ddb, {}, {}, {}, { resolveScope: async () => ({ type: 'school' }) }, {}, {}, {}, {});
  }, 120_000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  it('finds the leaver past the first roster read, with status, exit year and phone corroboration', async () => {
    const res = await svc.checkDuplicateDetailed('zara', 'ADHIKARI', '2015-02-03', schoolId, ctx, { guardianPhones: ['+977 980-123-4567'], withExitYear: true });
    const leaver = res.find((r) => r.student.studentId === ids.leaver)!;
    expect(leaver).toMatchObject({ confidence: 'high', reasons: ['name_dob_exact', 'guardian_phone'], exitYear: '2025' });
    expect(leaver.student.status).toBe('withdrawn');
    expect(res.map((r) => r.student.studentId)).toContain(ids.returning);
  }, 60_000);

  it('the candidates read groups the two records of one child and not the twins', async () => {
    const page = await svc.findDuplicateCandidates(schoolId, ctx, 50);
    expect(page.total).toBe(1);
    expect(page.items[0].students.map((s) => s.studentId).sort()).toEqual([ids.leaver, ids.returning].sort());
    expect(JSON.stringify(page)).not.toContain(ids.twinA);
  }, 60_000);
});
