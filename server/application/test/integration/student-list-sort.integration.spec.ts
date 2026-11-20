/**
 * ACAD-5.B01 (#1257.1, #1257.2): the sorted student list over DynamoDB Local.
 * A roster larger than one index read (1,000 rows) is ordered as a whole,
 * every page carries the same total, the last page ends the list, and a
 * status filter narrows both the rows and the total. Another school's
 * students are never listed.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { StudentsService } from '../../microservices/academics/src/students/students.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity, type Student } from '../../microservices/academics/src/common/entities/student.entity';
import { compareStudents } from '../../microservices/academics/src/students/student-list-order';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';
import { names } from './realistic-names';

describe('student list sort and total (DynamoDB Local, ACAD-5.B01)', () => {
  const table = uniqueTableName('student-list-sort');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const otherSchool = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const ctx = { tenantId, userId: 'fixture-admin', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
  const GRADES = ['NUR', 'LKG', 'UKG', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'];
  const ACTIVE = 1080;
  const WITHDRAWN = 40;
  let svc: StudentsService;
  const roster: Student[] = [];

  const people = names(1200, 5);
  const student = (school: string, i: number, status: string) => {
    const { first, last } = people[i];
    return createStudentEntity(tenantId, randomUUID(), school, {
      schoolId: school, firstName: first, lastName: last, studentNumber: `SN-${i}`, status,
      currentGradeLevel: GRADES[i % GRADES.length], enrollmentDate: `2025-04-${String((i % 28) + 1).padStart(2, '0')}`,
      dateOfBirth: '2015-01-01', gender: 'F', createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1,
    } as any);
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (let i = 0; i < ACTIVE; i++) roster.push(student(schoolId, i, 'active'));
    for (let i = 0; i < WITHDRAWN; i++) roster.push(student(schoolId, ACTIVE + i, 'withdrawn'));
    const rows = [...roster, ...Array.from({ length: 30 }, (_, i) => student(otherSchool, i, 'active'))];
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    }
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope: any = { resolveScope: jest.fn(async () => ({ type: 'school' })) };
    svc = new (StudentsService as any)(ddb, {}, {}, {}, dataScope, {}, {}, {}, {});
  }, 120_000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  async function pageAll(filters: any) {
    const ids: string[] = [];
    const totals = new Set<number>();
    let cursor: string | undefined;
    for (let requests = 0; requests < 100; requests++) {
      const res = await svc.listStudents(schoolId, ctx, 200, cursor, filters);
      ids.push(...res.items.map((s) => s.studentId));
      totals.add(res.total!);
      cursor = res.lastEvaluatedKey;
      if (!res.hasMore) return { ids, totals };
      expect(res.items).toHaveLength(200);
    }
    throw new Error('did not end');
  }

  it.each(['name', 'grade', 'enrollmentDate'] as const)('sort=%s orders the whole roster across index reads, with one total', async (sort) => {
    const { ids, totals } = await pageAll({ sort });
    expect(ids).toEqual([...roster].sort(compareStudents(sort)).map((s) => s.studentId));
    expect([...totals]).toEqual([ACTIVE + WITHDRAWN]);
  }, 60_000);

  it('a status filter narrows the rows and the total', async () => {
    const { ids, totals } = await pageAll({ sort: 'name', status: 'withdrawn' });
    expect(ids).toHaveLength(WITHDRAWN);
    expect([...totals]).toEqual([WITHDRAWN]);
  }, 60_000);

  it('a cursor of one sort does not resume another', async () => {
    const first = await svc.listStudents(schoolId, ctx, 200, undefined, { sort: 'name' });
    await expect(svc.listStudents(schoolId, ctx, 200, first.lastEvaluatedKey, { sort: 'grade' })).rejects.toBeInstanceOf(BadRequestException);
  }, 60_000);
});
