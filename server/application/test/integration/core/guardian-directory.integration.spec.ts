/**
 * CORE-11.B05 (GP-08): the guardian directory against DynamoDB Local — the
 * school roster read through GSI1 (every page), guardians gathered across
 * students by email, and the cursor over the gathered list.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../../../microservices/academics/src/common/services/dynamodb-client.service';
import { GSIKeyBuilder } from '../../../microservices/academics/src/common/entities/base.entity';
import { GuardianDirectoryService } from '../../../microservices/academics/src/students/guardian-directory';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';

const T1 = 'c0de0000-0000-4000-8000-0000000000b9';
const SCHOOL = 'c0de0000-0000-4000-8000-0000000000c9';
const OTHER_SCHOOL = 'c0de0000-0000-4000-8000-0000000000d9';
const ctx = { tenantId: T1, userId: 'principal-1', jwtToken: 'jwt', role: 'User' } as never;

describe('guardian directory (CORE-11.B05, DynamoDB Local)', () => {
  const table = uniqueTableName('academics');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let svc: GuardianDirectoryService;
  const seed = (studentId: string, schoolId: string, firstName: string, guardians: Record<string, unknown>[], status = 'active') => doc.send(new PutCommand({
    TableName: table,
    Item: {
      tenantId: T1, entityKey: `STUDENT#${studentId}`, entityType: 'STUDENT', studentId, firstName, lastName: 'Rai', primarySchoolId: schoolId,
      currentGradeLevel: '4', status, guardians, gsi1pk: GSIKeyBuilder.schoolScope(T1, schoolId), gsi1sk: `STUDENT#Rai#${firstName}#${studentId}`,
    },
  }));
  const guardian = (firstName: string, email: string) => ({
    guardianId: `${firstName}-g`, relationship: 'mother', firstName, lastName: 'Rai', email, isPrimary: true, canPickup: true, hasPortalAccess: false,
  });

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);
    const dataScope = { resolveScope: async () => ({ type: 'school', schoolId: SCHOOL, role: 'Principal' }) };
    svc = new GuardianDirectoryService(ddb, dataScope as never);
    await seed('st-1', SCHOOL, 'Asha', [guardian('Sita', 'sita@example.test')]);
    await seed('st-2', SCHOOL, 'Hari', [guardian('Sita', 'SITA@example.test'), guardian('Gita', 'gita@example.test')]);
    await seed('st-3', SCHOOL, 'Mina', [guardian('Old', 'old@example.test')], 'withdrawn');
    await seed('st-4', OTHER_SCHOOL, 'Ravi', [guardian('Elsewhere', 'elsewhere@example.test')]);
  }, 60000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
  });

  it('gathers the school\'s current guardians across students, and leaves out other schools and withdrawn students', async () => {
    const page = await svc.list(SCHOOL, {}, ctx);
    expect(page.items.map((i) => [i.firstName, i.students.map((s) => s.firstName)])).toEqual([
      ['Gita', ['Hari']],
      ['Sita', ['Asha', 'Hari']],
    ]);
    expect(page.total).toBe(2);
  });

  it('pages of one cover the same guardians', async () => {
    const first = await svc.list(SCHOOL, { limit: 1 }, ctx);
    const second = await svc.list(SCHOOL, { limit: 1, cursor: first.lastEvaluatedKey }, ctx);
    expect([...first.items, ...second.items].map((i) => i.firstName)).toEqual(['Gita', 'Sita']);
  });
});
