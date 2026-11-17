/**
 * CORE-5.B07 (GP-02, GP-03) — a guardian's requested portal access is stored
 * as `portalIntent`, never as `hasPortalAccess`; with `portalProvisioningMode`
 * = `queue`, the student write carries a `PROVISION_GUARDIAN_PORTAL` outbox
 * item per guardian to provision, signed with the job context, instead of an
 * inline call on the operator's token after the response.
 */
import { Logger } from '@nestjs/common';
import { verifyJobContext } from '@app/common-utils';
import { StudentsService } from './students.service';
import { GUARDIAN_PROVISION_SCOPE, PROVISION_GUARDIAN_PORTAL } from './guardian-portal-provisioning';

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
const queueMode = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { portalProvisioningMode: 'queue' } }); };

describe('guardian portal provisioning (CORE-5.B07)', () => {
  beforeEach(() => {
    process.env.JOB_CONTEXT_KEY = KEY;
    for (const level of ['log', 'warn', 'error', 'debug'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    delete process.env.JOB_CONTEXT_KEY;
    jest.restoreAllMocks();
  });

  describe('createStudent', () => {
    it('stores the request as portalIntent; hasPortalAccess stays false until a link', async () => {
      const { svc, dynamoDBClient } = build();
      await svc.createStudent(createDto([guardianDto(), guardianDto({ firstName: 'H', email: 'h@example.test', hasPortalAccess: false })]), ctx);
      const [first, second] = dynamoDBClient.putItem.mock.calls[0][1].guardians;
      expect(first).toMatchObject({ hasPortalAccess: false, portalIntent: true });
      expect(second.hasPortalAccess).toBe(false);
      expect(second).not.toHaveProperty('portalIntent');
    });

    it('inline (default): a plain put, then the account is created inline for the requested guardian only', async () => {
      const { svc, dynamoDBClient, identityClient } = build();
      await svc.createStudent(createDto([guardianDto(), guardianDto({ firstName: 'H', email: 'h@example.test', hasPortalAccess: false })]), ctx);
      await flush();
      expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
      expect(identityClient.createParentAccount).toHaveBeenCalledTimes(1);
      expect(identityClient.createParentAccount.mock.calls[0][0]).toMatchObject({ email: 'g.one@example.test' });
    });

    it('queue: the student put and one outbox item per guardian to provision commit together; nothing runs inline', async () => {
      queueMode();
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

    it('queue with nothing to provision is the plain put', async () => {
      queueMode();
      const { svc, dynamoDBClient } = build();
      await svc.createStudent(createDto([guardianDto({ hasPortalAccess: false })]), ctx);
      expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
      expect(dynamoDBClient.putItem).toHaveBeenCalledTimes(1);
    });

    it('queue without a job-context key provisions inline as before', async () => {
      queueMode();
      delete process.env.JOB_CONTEXT_KEY;
      const { svc, dynamoDBClient, identityClient } = build();
      await svc.createStudent(createDto([guardianDto()]), ctx);
      await flush();
      expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
      expect(identityClient.createParentAccount).toHaveBeenCalledTimes(1);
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

    it('inline: the added guardian stores its request, the stored one keeps its own, and nothing is queued', async () => {
      const { svc, dynamoDBClient } = build(stored);
      svc.toStudentResponse = jest.fn((s: unknown) => s);
      await svc.updateStudent('student-1', { guardians: payload }, ctx);
      const written = dynamoDBClient.updateItem.mock.calls[0][4][':guardians'];
      expect(written[0]).toMatchObject({ guardianId: G1, portalIntent: true, hasPortalAccess: false });
      expect(written[1]).toMatchObject({ firstName: 'New', portalIntent: true, hasPortalAccess: false });
      expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });

    it('queue: one outbox item for the added guardian rides the student update', async () => {
      queueMode();
      const { svc, dynamoDBClient, dispatch } = build(stored);
      svc.toStudentResponse = jest.fn((s: unknown) => s);
      await svc.updateStudent('student-1', { guardians: payload }, ctx);
      const [update, ...rest] = dynamoDBClient.transactWrite.mock.calls[0][1];
      expect(update.Update.ConditionExpression).toBe('attribute_exists(entityKey)');
      const added = update.Update.ExpressionAttributeValues[':guardians'][1];
      expect(rest).toHaveLength(1);
      expect(rest[0].Put.Item).toMatchObject({ kind: PROVISION_GUARDIAN_PORTAL, payload: { studentId: 'student-1', guardianId: added.guardianId, schoolId: 'school-1' } });
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });
});
