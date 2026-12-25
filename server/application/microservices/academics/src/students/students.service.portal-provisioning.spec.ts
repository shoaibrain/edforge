/**
 * CORE-5.B07 (GP-02, GP-03) — a guardian's requested portal access is stored
 * as `portalIntent`, never as `hasPortalAccess`; the student write carries a
 * `PROVISION_GUARDIAN_PORTAL` outbox item per guardian to provision, signed
 * with the job context, instead of an inline call on the operator's token
 * after the response (inline only when no job-context key is configured).
 */
import { Logger } from '@nestjs/common';
import { GUARDIAN_PROVISION_SCOPE, verifyJobContext } from '@app/common-utils';
import { StudentsService } from './students.service';
import { PROVISION_GUARDIAN_PORTAL } from './guardian-portal-provisioning';

const KEY = 'test-job-context-key';
const ctx = { tenantId: 'tenant-a', userId: 'user-admin', jwtToken: 'jwt', role: 'TenantAdmin' as const, username: 'admin' };
const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';

const guardianDto = (over: Record<string, unknown> = {}) => ({
  relationship: 'mother' as const, firstName: 'G', lastName: 'One', email: 'g.one@example.test',
  isPrimary: true, canPickup: true, hasPortalAccess: true, ...over,
});

function build(stored?: Record<string, unknown>) {
  const dynamoDBClient: Record<string, jest.Mock> = {
    getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
    getItem: jest.fn().mockResolvedValue(stored ?? null),
    putItem: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn(async () => ({ ...stored })),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    getSystemClient: jest.fn().mockReturnValue({}),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const identityClient = {
    getSchool: jest.fn().mockResolvedValue({ schoolId: 'school-1', schoolCode: 'WHS' }),
    createParentAccount: jest.fn().mockResolvedValue(null),
    createStudentAccount: jest.fn().mockResolvedValue(null),
  };
  const svc = new (StudentsService as any)(
    dynamoDBClient,
    { publishStudentCreated: jest.fn().mockResolvedValue(undefined), publishStudentUpdated: jest.fn().mockResolvedValue(undefined) },
    identityClient,
    { generateStudentUniqueId: jest.fn().mockResolvedValue('WHS-2026-00001') },
    { invalidateScope: jest.fn() },
    {},
    {},
  );
  svc.findByEmisStudentId = jest.fn().mockResolvedValue(null);
  const dispatch = jest.fn().mockResolvedValue(undefined);
  svc.outbox = {
    transactPut: (item: Record<string, unknown>) => ({ Put: { TableName: 'edforge-academics-basic', Item: item, ConditionExpression: 'attribute_not_exists(entityKey)' } }),
    dispatch,
  };
  return { svc, dynamoDBClient, identityClient, dispatch };
}

const createDto = (guardians: Record<string, unknown>[]) => ({
  schoolId: 'school-1', firstName: 'Test', lastName: 'Student', dateOfBirth: '2015-01-01', gender: 'male' as const, currentGradeLevel: '1', guardians,
});
const flush = () => new Promise((r) => setImmediate(r));

describe('guardian portal provisioning (CORE-5.B07)', () => {
  beforeEach(() => {
    process.env.JOB_CONTEXT_KEY = KEY;
    for (const level of ['log', 'warn', 'error', 'debug'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
  });
  afterEach(() => {
    delete process.env.JOB_CONTEXT_KEY;
    jest.restoreAllMocks();
  });

  describe('createStudent', () => {
    it('queues no login for a guardian marked "no contact" on another child, and records why', async () => {
      const { svc, dynamoDBClient, identityClient } = build();
      dynamoDBClient.query.mockResolvedValue({ items: [{ guardians: [{ email: 'g.one@example.test', contactRestricted: true }] }] });
      await svc.createStudent(createDto([guardianDto({ guardianId: G1 }), guardianDto({ guardianId: G2, firstName: 'H', email: 'h@example.test' })]), ctx);
      await flush();
      const [studentPut, ...outbox] = dynamoDBClient.transactWrite.mock.calls[0][1];
      expect(outbox.map((o: any) => o.Put.Item.payload.guardianId)).toEqual([G2]);
      expect(studentPut.Put.Item.guardians[0]).toMatchObject({ linkStatus: 'failed', linkFailureCode: 'CONTACT_RESTRICTED' });
      expect(identityClient.createParentAccount).not.toHaveBeenCalled();
    });

    it('stores the request as portalIntent; hasPortalAccess stays false until a link', async () => {
      const { svc, dynamoDBClient } = build();
      await svc.createStudent(createDto([guardianDto(), guardianDto({ firstName: 'H', email: 'h@example.test', hasPortalAccess: false })]), ctx);
      const [first, second] = dynamoDBClient.transactWrite.mock.calls[0][1][0].Put.Item.guardians;
      expect(first).toMatchObject({ hasPortalAccess: false, portalIntent: true });
      expect(second.hasPortalAccess).toBe(false);
      expect(second).not.toHaveProperty('portalIntent');
    });

    it('the student put and one outbox item per guardian to provision commit together; nothing runs inline', async () => {
      const { svc, dynamoDBClient, identityClient, dispatch } = build();
      await svc.createStudent(createDto([
        guardianDto({ guardianId: G1 }),
        guardianDto({ guardianId: G2, firstName: 'H', email: undefined }),
        guardianDto({ firstName: 'I', email: 'i@example.test', hasPortalAccess: false }),
      ]), ctx);
      await flush();

      expect(dynamoDBClient.putItem).not.toHaveBeenCalled();
      const [studentPut, ...outbox] = dynamoDBClient.transactWrite.mock.calls[0][1];
      expect(studentPut.Put.Item).toMatchObject({ entityType: 'STUDENT' });
      expect(outbox).toHaveLength(1);
      const item = outbox[0].Put.Item;
      expect(item).toMatchObject({
        entityType: 'OUTBOX', kind: PROVISION_GUARDIAN_PORTAL, status: 'pending',
        payload: { studentId: studentPut.Put.Item.studentId, guardianId: G1, schoolId: 'school-1' },
      });
      expect(item.payload).not.toHaveProperty('email');
      expect(verifyJobContext(item.payload.job, KEY, { scope: GUARDIAN_PROVISION_SCOPE })).toMatchObject({ tenantId: 'tenant-a', actorUserId: 'user-admin' });
      expect(outbox[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
      expect(dispatch).toHaveBeenCalledWith(item);
      expect(identityClient.createParentAccount).not.toHaveBeenCalled();
    });

    it('nothing to provision is the plain put', async () => {
      const { svc, dynamoDBClient } = build();
      await svc.createStudent(createDto([guardianDto({ hasPortalAccess: false })]), ctx);
      expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
      expect(dynamoDBClient.putItem).toHaveBeenCalledTimes(1);
    });

    it('without a job-context key, a plain put and the account is created inline for the requested guardian only', async () => {
      delete process.env.JOB_CONTEXT_KEY;
      const { svc, dynamoDBClient, identityClient } = build();
      await svc.createStudent(createDto([guardianDto(), guardianDto({ firstName: 'H', email: 'h@example.test', hasPortalAccess: false })]), ctx);
      await flush();
      expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
      expect(identityClient.createParentAccount).toHaveBeenCalledTimes(1);
      expect(identityClient.createParentAccount.mock.calls[0][0]).toMatchObject({ email: 'g.one@example.test' });
    });
  });

  describe('adding a guardian (updateStudent)', () => {
    const stored = {
      studentId: 'student-1', tenantId: 'tenant-a', firstName: 'T', lastName: 'S', primarySchoolId: 'school-1', currentGradeLevel: '1',
      status: 'active', version: 1,
      guardians: [{ guardianId: G1, relationship: 'father', firstName: 'F', lastName: 'One', email: 'f@example.test', isPrimary: true, canPickup: true, hasPortalAccess: false, portalIntent: true }],
    };
    const payload = [
      { ...guardianDto({ guardianId: G1, firstName: 'F', email: 'f@example.test', hasPortalAccess: false }) },
      guardianDto({ firstName: 'New', email: 'new@example.test', isPrimary: false }),
    ];

    it('one outbox item for the added guardian rides the student update; the stored guardian keeps its own request', async () => {
      const { svc, dynamoDBClient, dispatch } = build(stored);
      svc.toStudentResponse = jest.fn((s: unknown) => s);
      await svc.updateStudent('student-1', { guardians: payload }, ctx);
      const [update, ...rest] = dynamoDBClient.transactWrite.mock.calls[0][1];
      expect(update.Update.ConditionExpression).toMatch(/attribute_exists\(entityKey\).*#version/);
      const written = update.Update.ExpressionAttributeValues[':guardians'];
      expect(written[0]).toMatchObject({ guardianId: G1, portalIntent: true, hasPortalAccess: false });
      expect(written[1]).toMatchObject({ firstName: 'New', portalIntent: true, hasPortalAccess: false });
      const added = written[1];
      expect(rest).toHaveLength(1);
      expect(rest[0].Put.Item).toMatchObject({ kind: PROVISION_GUARDIAN_PORTAL, payload: { studentId: 'student-1', guardianId: added.guardianId, schoolId: 'school-1' } });
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });
});
