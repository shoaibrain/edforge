/**
 * ACAD-5.B12 (#1262.3): the movements read over DynamoDB Local. The school
 * holds more associations than one index read, across two academic years;
 * the read lists the entries and exits whose dates fall in the range, with
 * type, reason and dates, in date order, paged with one total, and leaves out
 * graduations, other schools and dates outside the range.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { BadRequestException } from '@nestjs/common';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('movements read (DynamoDB Local, ACAD-5.B12)', () => {
  const table = uniqueTableName('movements');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const otherSchool = randomUUID();
  const [lastYear, thisYear] = [randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const ctx = { tenantId, userId: 'u', jwtToken: 'j', role: 'TenantAdmin' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  let svc: EnrollmentService;
  let scope: any = { type: 'school' };
  const ids = { joined: randomUUID(), transferIn: randomUUID(), withdrew: randomUUID(), transferredOut: randomUUID(), graduated: randomUUID() };

  const row = (school: string, year: string, studentId: string, data: Record<string, unknown>) =>
    createEnrollmentEntity(tenantId, randomUUID(), studentId, school, year, { gradeLevel: '5', status: 'enrolled', entryDate: '2025-04-14', ...meta, ...data } as any);

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    const rows: unknown[] = Array.from({ length: 1050 }, (_, i) => row(schoolId, lastYear, randomUUID(), { studentName: `Filler ${i}` }));
    rows.push(
      row(schoolId, thisYear, ids.joined, { studentName: 'Asha Rai', entryDate: '2026-05-03', enrollmentType: 'new' }),
      row(schoolId, thisYear, ids.transferIn, { studentName: 'Bina Rai', entryDate: '2026-05-10', enrollmentType: 'transfer', previousSchoolName: 'Shanti School' }),
      row(schoolId, thisYear, ids.withdrew, { studentName: 'Chandra Rai', entryDate: '2026-04-14', status: 'withdrawn', exitWithdrawDate: '2026-05-20', exitWithdrawTypeDescriptor: 'uri://ed-fi.org/ExitWithdrawTypeDescriptor#Migrated', notes: 'Moved away' }),
      row(schoolId, lastYear, ids.transferredOut, { studentName: 'Dev Rai', status: 'transferred', exitWithdrawDate: '2026-05-21', exitWithdrawTypeDescriptor: 'Transferred', transferReason: 'Family moved' }),
      row(schoolId, lastYear, ids.graduated, { studentName: 'Eka Rai', status: 'graduated', exitWithdrawDate: '2026-05-22' }),
      row(otherSchool, thisYear, randomUUID(), { studentName: 'Elsewhere', entryDate: '2026-05-05' }),
    );
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map((Item) => ({ PutRequest: { Item: JSON.parse(JSON.stringify(Item)) } })) } }));
    }
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope: any = {
      resolveScope: async () => scope,
      filterByStudentScope: (s: any, items: any[]) => (s.type === 'school' ? items : items.filter((i) => s.studentIds.includes(i.studentId))),
    };
    svc = new EnrollmentService(ddb, {} as never, dataScope, {} as never, {} as never);
  }, 120_000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
  });

  it('lists entries and exits in the range across years and index reads, in date order, paged with one total', async () => {
    scope = { type: 'school' };
    const first = await svc.listMovements(schoolId, { from: '2026-05-01', to: '2026-05-31', limit: 2 }, ctx);
    expect(first).toMatchObject({ total: 4, hasMore: true, counts: { entries: 2, exits: 2 } });
    const second = await svc.listMovements(schoolId, { from: '2026-05-01', to: '2026-05-31', limit: 2, cursor: first.lastEvaluatedKey }, ctx);
    expect(second.hasMore).toBe(false);
    const all = [...first.items, ...second.items];
    expect(all.map((m) => [m.kind, m.date, m.studentId])).toEqual([
      ['entry', '2026-05-03', ids.joined],
      ['entry', '2026-05-10', ids.transferIn],
      ['exit', '2026-05-20', ids.withdrew],
      ['exit', '2026-05-21', ids.transferredOut],
    ]);
    expect(all[1]).toMatchObject({ enrollmentType: 'transfer', previousSchoolName: 'Shanti School' });
    expect(all[2]).toMatchObject({ exitStatus: 'withdrawn', exitCode: 'Migrated', note: 'Moved away' });
    expect(all[3]).toMatchObject({ exitStatus: 'transferred', exitCode: 'TransferredToOtherSchool', note: 'Family moved' });
    expect(JSON.stringify(all)).not.toContain(ids.graduated);
  }, 60_000);

  it('a section-scoped reader sees only their students; a bad range and another range\'s cursor are refused', async () => {
    scope = { type: 'section', studentIds: [ids.withdrew] };
    const res = await svc.listMovements(schoolId, { from: '2026-05-01', to: '2026-05-31', limit: 50 }, ctx);
    expect(res.items.map((m) => m.studentId)).toEqual([ids.withdrew]);
    scope = { type: 'school' };
    await expect(svc.listMovements(schoolId, { from: '2026-06-01', to: '2026-05-01', limit: 50 }, ctx)).rejects.toMatchObject({ response: { code: 'MOVEMENTS_RANGE_INVALID' } });
    const page = await svc.listMovements(schoolId, { from: '2026-05-01', to: '2026-05-31', limit: 1 }, ctx);
    await expect(svc.listMovements(schoolId, { from: '2026-05-01', to: '2026-05-30', limit: 1, cursor: page.lastEvaluatedKey }, ctx)).rejects.toBeInstanceOf(BadRequestException);
  }, 60_000);
});
