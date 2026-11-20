/**
 * Persona fixture self-test (CORE-0.B03): each persona resolves to the school
 * roles it is meant to hold — first from the rows alone, then through identity's
 * real RolesService.getUserRoles against DynamoDB Local.
 */
import 'reflect-metadata';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { RolesService } from '../../../microservices/identity/src/roles/roles.service';
import { DynamoDBClientService } from '../../../microservices/identity/src/common/services/dynamodb-client.service';
import type { RoleAssignment } from '../../../microservices/identity/src/common/entities/role-assignment.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './tables';
import {
  KIDS,
  PERSONA_KEYS,
  S1,
  S2,
  S3,
  T1,
  T2,
  buildPersonaWorld,
  resolvedSchoolRoles,
  seedPersonaWorld,
} from './fixtures/personas';

const world = buildPersonaWorld();
const roleRows = world.identityRows.filter((r) => r.entityType === 'ROLE_ASSIGNMENT') as unknown as RoleAssignment[];

describe('persona fixtures (pure)', () => {
  it.each(PERSONA_KEYS)('%s resolves to its expected school roles', (key) => {
    const p = world.personas[key];
    expect(resolvedSchoolRoles(roleRows, p.userId)).toEqual(p.expectedRoles);
  });

  it('covers the multi-role, two-school, revoked and other-tenant cases', () => {
    const { personas: p } = world;
    expect(p.teachParentS1.expectedRoles).toEqual({ [S1]: ['Parent', 'Teacher'] });
    expect(p.teachS1S2.expectedRoles).toEqual({ [S1]: ['Teacher'], [S2]: ['Teacher'] });
    expect(p.parentP.expectedRoles).toEqual({ [S1]: ['Parent'], [S2]: ['Parent'] });
    for (const k of ['noRole', 'inactiveRoleS1', 'expiredRoleS1', 'staffTerminated', 'adminT1'] as const) expect(p[k].expectedRoles).toEqual({});
    expect(p.otherSchoolS2.expectedRoles).toEqual({ [S2]: ['Teacher'] });
    expect(p.userT2.tenantId).toBe(T2);
    expect(p.userT2.expectedRoles).toEqual({ [S3]: ['Teacher'] });
  });

  it('the multi-role row stores the senior role as primary, as RolesService writes it', () => {
    const row = roleRows.find((r) => r.userId === world.personas.teachParentS1.userId)!;
    expect(row.role).toBe('Teacher');
    expect(row.roles).toEqual(['Teacher', 'Parent']);
  });

  it('JWT claims carry the tenant, global role and tenant group the auth strategy checks', () => {
    for (const p of Object.values(world.personas)) {
      expect(p.claims.sub).toBe(p.userId);
      expect(p.claims['custom:tenantId']).toBe(p.tenantId);
      expect(p.claims['custom:userRole']).toBe(p.globalRole);
      expect(p.claims['cognito:groups']).toEqual([p.tenantId]);
    }
    expect(world.personas.adminT1.claims['custom:userRole']).toBe('TenantAdmin');
  });

  it('guardian copies: linked guardians carry userId; the GP-01 guardian has the email but no userId', () => {
    const kid = (id: string) => world.academicsRows.find((r) => r.studentId === id) as { guardians: Array<{ email: string; userId?: string }> };
    const a = kid(KIDS.kidA.id).guardians;
    expect(a.map((g) => g.userId)).toEqual(
      expect.arrayContaining([world.personas.parentP.userId, world.personas.parentQ.userId, world.personas.teachParentS1.userId]),
    );
    const unlinked = kid(KIDS.kidB.id).guardians.find((g) => g.email === world.personas.parentUnlinked.email)!;
    expect(unlinked.userId).toBeUndefined();
    expect(kid(KIDS.kidC.id).guardians.map((g) => g.userId)).toEqual([world.personas.parentP.userId]);
  });

  it('the terminated staff member keeps a USER row (a login) with a terminated STAFF row', () => {
    const p = world.personas.staffTerminated;
    expect(world.identityRows.some((r) => r.entityType === 'USER' && r.userId === p.userId)).toBe(true);
    const staff = world.identityRows.find((r) => r.entityType === 'STAFF' && r.staffId === p.staffId)!;
    expect(staff).toMatchObject({ employmentStatus: 'terminated', userId: p.userId });
  });

  it('all synthetic: example.test emails only, and every row is keyed to T1 or T2', () => {
    for (const p of Object.values(world.personas)) expect(p.email).toMatch(/@example\.test$/);
    for (const r of [...world.identityRows, ...world.academicsRows]) expect([T1, T2]).toContain(r.tenantId);
  });
});

describe('persona fixtures (DynamoDB Local, through RolesService)', () => {
  const identity = uniqueTableName('identity');
  const academics = uniqueTableName('academics');
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let roles: RolesService;

  beforeAll(async () => {
    raw = localDynamoDB();
    await createCoreTable(raw, identity);
    await createCoreTable(raw, academics);
    doc = documentClient(raw);
    await seedPersonaWorld(doc, { identity, academics }, world);
    process.env.TABLE_NAME = identity;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc as never);
    roles = new RolesService(ddb, { publish: async () => undefined } as never);
  }, 60000);

  afterAll(async () => {
    await deleteCoreTable(raw, identity);
    await deleteCoreTable(raw, academics);
    raw?.destroy();
  });

  it.each(PERSONA_KEYS)('%s: getUserRoles returns exactly the expected school roles', async (key) => {
    const p = world.personas[key];
    const got = await roles.getUserRoles(p.userId, { tenantId: p.tenantId, userId: p.userId, jwtToken: 'jwt' } as never);
    const bySchool: Record<string, string[]> = {};
    for (const r of got.schoolRoles) bySchool[r.schoolId] = [...(r.roles ?? [r.role])].sort();
    expect(bySchool).toEqual(p.expectedRoles);
    expect(got.globalRole).toBe(p.globalRole);
  });

  it('students are stored where the academics service reads them', async () => {
    const got = await doc.send(new GetCommand({ TableName: academics, Key: { tenantId: T1, entityKey: `STUDENT#${KIDS.kidA.id}` } }));
    expect(got.Item?.studentId).toBe(KIDS.kidA.id);
  });
});
