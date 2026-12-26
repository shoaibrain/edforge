/**
 * Platform Core harness self-test (CORE-0.B01): the production table schema
 * builds on DynamoDB Local, an academics student with a guardian round-trips
 * through StudentsService, and the fake Cognito behaves like the admin API.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { DescribeTableCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDisableUserCommand,
  AdminGetUserCommand,
  AdminUserGlobalSignOutCommand,
  CognitoIdentityProviderClient,
  DescribeUserPoolCommand,
  ListUsersInGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import type { StudentResponseDto } from '@aibrains/shared-types';
import { StudentsService } from '../../../microservices/academics/src/students/students.service';
import { DynamoDBClientService } from '../../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../../microservices/academics/src/common/entities/student.entity';
import { TABLE_SCHEMA as schema, createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';
import { FakeCognito } from './fake-cognito';

const TENANT = 'aaaaaaaa-1111-4111-8111-111111111111';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222222';

describe('core harness: academics table + student round-trip (DynamoDB Local)', () => {
  const table = uniqueTableName('academics');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, table);
    doc = documentClient(raw);
    process.env.TABLE_NAME = table;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc as never);
  }, 60000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
  });

  it('creates the table with the production key schema and every index', async () => {
    const t = (await raw.send(new DescribeTableCommand({ TableName: table }))).Table!;
    expect(t.KeySchema).toEqual(schema.KeySchema);
    expect((t.GlobalSecondaryIndexes ?? []).map((g) => g.IndexName).sort()).toEqual(
      schema.GlobalSecondaryIndexes.map((g) => g.IndexName).sort(),
    );
  });

  it('a student with a guardian written by the entity factory reads back through StudentsService', async () => {
    const studentId = randomUUID();
    const guardianId = randomUUID();
    const row = createStudentEntity(TENANT, studentId, SCHOOL, {
      schoolId: SCHOOL, firstName: 'Test', lastName: 'Student', studentNumber: 'SN-1', status: 'active',
      currentGradeLevel: '6', dateOfBirth: '2015-01-01', gender: 'F',
      guardians: [{ guardianId, relationship: 'mother', firstName: 'Test', lastName: 'Guardian', email: 'guardian@example.test',
        isPrimary: true, hasPortalAccess: true, canPickup: true }],
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', createdBy: 's', updatedBy: 's', version: 1,
    } as never);
    await doc.send(new PutCommand({ TableName: table, Item: row as never }));

    const svc = new (StudentsService as never as new (...a: unknown[]) => StudentsService)(ddb, {}, {}, {}, { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true, checkStudentInScope: async () => true }, {}, {}, {}, {});
    const ctx = { tenantId: TENANT, userId: 'op', role: 'TenantAdmin', jwtToken: 'jwt' } as never;
    const got = (await svc.getStudent(studentId, ctx, SCHOOL)) as StudentResponseDto;
    expect(got.studentId).toBe(studentId);
    // 5.B09: portal access is derived from a linked user; a stored flag without one reads back as missing.
    expect(got.guardians?.[0]).toMatchObject({ guardianId, hasPortalAccess: false, linkStatus: 'missing' });
  });
});

describe('core harness: fake Cognito', () => {
  const fake = new FakeCognito();
  const client = new CognitoIdentityProviderClient({ region: 'us-east-1' });
  beforeAll(() => fake.install());
  afterAll(() => fake.restore());

  it('creates, groups, lists, disables and signs out users like the admin API', async () => {
    const created = await client.send(new AdminCreateUserCommand({
      UserPoolId: 'p', Username: 'a@example.test',
      UserAttributes: [{ Name: 'email', Value: 'a@example.test' }, { Name: 'custom:tenantId', Value: TENANT }],
    }));
    expect(created.User?.Enabled).toBe(true);
    await client.send(new AdminAddUserToGroupCommand({ UserPoolId: 'p', Username: 'a@example.test', GroupName: TENANT }));
    const members = await client.send(new ListUsersInGroupCommand({ UserPoolId: 'p', GroupName: TENANT }));
    expect(members.Users?.map((u) => u.Username)).toEqual(['a@example.test']);

    await client.send(new AdminDisableUserCommand({ UserPoolId: 'p', Username: 'a@example.test' }));
    await client.send(new AdminUserGlobalSignOutCommand({ UserPoolId: 'p', Username: 'a@example.test' }));
    const got = await client.send(new AdminGetUserCommand({ UserPoolId: 'p', Username: 'a@example.test' }));
    expect(got.Enabled).toBe(false);
    expect(got.UserAttributes?.find((a) => a.Name === 'custom:tenantId')?.Value).toBe(TENANT);
    expect(fake.users.get('a@example.test')?.globalSignOuts).toBe(1);
  });

  it('raises the same errors Cognito raises', async () => {
    await expect(client.send(new AdminCreateUserCommand({ UserPoolId: 'p', Username: 'a@example.test' })))
      .rejects.toMatchObject({ name: 'UsernameExistsException' });
    await expect(client.send(new AdminGetUserCommand({ UserPoolId: 'p', Username: 'missing@example.test' })))
      .rejects.toMatchObject({ name: 'UserNotFoundException' });
  });

  it('refuses commands it does not implement, so a test cannot pass by skipping Cognito', async () => {
    await expect(client.send(new DescribeUserPoolCommand({ UserPoolId: 'p' }))).rejects.toThrow(/not implemented/);
  });

  it('seeds a user that belongs to another tenant (for SEC-04 tests)', () => {
    const u = fake.addUser('other@example.test', { 'custom:tenantId': 'other-tenant' }, { status: 'CONFIRMED' });
    expect(u.attributes['custom:tenantId']).toBe('other-tenant');
    expect(u.sub).toMatch(/^00000000-/);
  });
});
