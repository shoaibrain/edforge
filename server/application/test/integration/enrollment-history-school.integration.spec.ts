/**
 * #767 (W1C-1.7): a student's enrollment history, read at a school, holds only
 * that school's enrollments; a TenantAdmin keeps the whole history. Over
 * DynamoDB Local with the real EnrollmentService, for a student enrolled at
 * two schools.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('enrollment history is scoped to the named school (DynamoDB Local, #767)', () => {
  const table = uniqueTableName('enroll-history');
  const tenantId = randomUUID();
  const schoolA = randomUUID();
  const schoolB = randomUUID();
  const studentId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME };
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  const staff = { tenantId, userId: 'principal-a', email: '', jwtToken: 'jwt', role: 'TenantUser' } as any;
  const admin = { ...staff, userId: 'admin', role: 'TenantAdmin' };
  let svc: EnrollmentService;

  const enrollment = (schoolId: string, yearId: string, status: string) => createEnrollmentEntity(tenantId, randomUUID(), studentId, schoolId, yearId, {
    gradeLevel: '5', enrollmentDate: '2025-04-14', enrollmentType: 'new', status, ...meta,
  } as never);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (const level of ['log', 'debug', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    await client.send(new BatchWriteCommand({ RequestItems: { [table]: [
      enrollment(schoolA, 'year-2024', 'transferred'),
      enrollment(schoolB, 'year-2025', 'enrolled'),
      enrollment(schoolB, 'year-2026', 'enrolled'),
    ].map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope = {
      resolveScope: async (_u: string, schoolId: string) => ({ type: 'school', schoolId, role: 'Principal' }),
      checkStudentInScope: async () => true,
    };
    svc = new EnrollmentService(ddb, {} as never, dataScope as never, {} as never, {} as never);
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

  it('a caller at school B sees only the two enrollments at school B', async () => {
    const rows = await svc.getStudentEnrollmentHistory(studentId, staff, schoolB);
    expect(rows.map((r) => [r.schoolId, r.academicYearId]).sort()).toEqual([[schoolB, 'year-2025'], [schoolB, 'year-2026']]);
  });

  it('a caller at school A sees only the enrollment at school A', async () => {
    const rows = await svc.getStudentEnrollmentHistory(studentId, staff, schoolA);
    expect(rows.map((r) => r.schoolId)).toEqual([schoolA]);
  });

  it('a TenantAdmin still gets the full history', async () => {
    const rows = await svc.getStudentEnrollmentHistory(studentId, admin, schoolA);
    expect(rows.map((r) => r.schoolId).sort()).toEqual([schoolA, schoolB, schoolB].sort());
  });
});
