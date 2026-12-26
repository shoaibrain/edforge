/**
 * `StudentsService.linkGuardianToUser` — the no-match branch (#521).
 *
 * Granting portal access is a two-step flow: the client creates the parent account in Identity,
 * then calls this to record the resulting `userId` on the guardian. Step 1 has therefore already
 * had a side effect by the time this runs.
 *
 * The no-match branch used to log a warning and `return`. The controller responds
 * `{ linked: true }` unconditionally, so a miss was reported to the operator as a success while
 * the freshly created portal account was left with nothing referencing it — and the record kept
 * `hasPortalAccess` in whatever state it was already in.
 *
 * Matching is `guardianId` first, then a case-insensitive email fallback. The fallback cannot
 * rescue a bad `guardianId` for a guardian that has no email, which is the entire imported
 * population in the pilot tenant — so the miss is reachable in practice, not theoretical.
 *
 * Harness mirrors students.service.guardianMerge.spec.ts — positional stubs, no DI.
 */

import { NotFoundException } from '@nestjs/common';
import { StudentsService } from './students.service';

const TENANT = 'tenant-a';
const STUDENT_ID = 'student-1';
const GUARDIAN_A = '11111111-1111-4111-8111-111111111111';
const GUARDIAN_B = '22222222-2222-4222-8222-222222222222';
const UNKNOWN_GUARDIAN = '99999999-9999-4999-8999-999999999999';
const NEW_USER_ID = 'auth-sub-dddd-eeee-ffff';

const ctx = {
  tenantId: TENANT,
  userId: 'user-admin',
  jwtToken: 'jwt',
  role: 'TenantAdmin' as const,
  username: 'admin',
};

function guardian(overrides: Record<string, any> = {}) {
  return {
    guardianId: GUARDIAN_A,
    relationship: 'father',
    firstName: 'Guardian',
    lastName: 'One',
    email: 'guardian.one@example.test',
    isPrimary: true,
    canPickup: true,
    hasPortalAccess: false,
    ...overrides,
  };
}

function build(opts: { guardians?: any[]; student?: any; userExists?: boolean } = {}) {
  const student =
    opts.student === null
      ? null
      : {
          studentId: STUDENT_ID,
          tenantId: TENANT,
          firstName: 'Test',
          lastName: 'Student',
          primarySchoolId: 'school-1',
          currentGradeLevel: '1',
          status: 'active',
          version: 1,
          guardians: opts.guardians ?? [guardian()],
        };

  const dynamoDBClient: any = {
    getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
    getItem: jest.fn().mockResolvedValue(student),
    query: jest.fn().mockResolvedValue({ items: [] }),
    getSystemClient: () => ({}),
    getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };

  const svc = new (StudentsService as any)(
    dynamoDBClient,
    { publishStudentUpdated: jest.fn().mockResolvedValue(undefined) },
    { getSchool: jest.fn().mockResolvedValue({ schoolId: 'school-1' }), userExistsInTenant: jest.fn().mockResolvedValue(opts.userExists ?? true) },
    { generateStudentUniqueId: jest.fn() },
    { invalidateScope: jest.fn() },
    {} as any,
    {} as any,
  );

  return { svc, dynamoDBClient, identity: (svc as any).identityClient };
}

/** The `:guardians` value handed to DynamoDB, if a write happened at all. */
function written(dynamoDBClient: any): any[] | undefined {
  return dynamoDBClient.transactWrite.mock.calls[0]?.[1]?.[0]?.Update?.ExpressionAttributeValues?.[':guardians'];
}

describe('linkGuardianToUser (#521)', () => {
  describe('the matching paths still work', () => {
    it('links by guardianId and marks portal access granted', async () => {
      const { svc, dynamoDBClient } = build();

      await svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, 'ignored@example.test', ctx);

      const out = written(dynamoDBClient);
      expect(out).toHaveLength(1);
      expect(out![0].userId).toBe(NEW_USER_ID);
      expect(out![0].hasPortalAccess).toBe(true);
    });

    it('falls back to the email when guardianId does not match', async () => {
      const { svc, dynamoDBClient } = build();

      await svc.linkGuardianToUser(
        STUDENT_ID,
        NEW_USER_ID,
        UNKNOWN_GUARDIAN,
        'GUARDIAN.ONE@EXAMPLE.TEST', // case-insensitive
        ctx,
      );

      expect(written(dynamoDBClient)![0].userId).toBe(NEW_USER_ID);
    });

    it('links the addressed guardian and leaves the others untouched', async () => {
      const other = guardian({
        guardianId: GUARDIAN_B,
        firstName: 'Guardian',
        lastName: 'Two',
        email: 'guardian.two@example.test',
        isPrimary: false,
      });
      const { svc, dynamoDBClient } = build({ guardians: [guardian(), other] });

      await svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_B, 'x@example.test', ctx);

      const out = written(dynamoDBClient)!;
      expect(out[1].userId).toBe(NEW_USER_ID);
      expect(out[0].userId).toBeUndefined();
      expect(out[0].hasPortalAccess).toBe(false);
    });
  });

  describe('the no-match branch must fail loudly, not silently succeed', () => {
    it('throws when neither guardianId nor email matches', async () => {
      const { svc } = build();

      await expect(
        svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, UNKNOWN_GUARDIAN, 'nobody@example.test', ctx),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('writes nothing when it cannot find the guardian', async () => {
      // The core regression: a miss used to fall through to `{ linked: true }` with no write.
      const { svc, dynamoDBClient } = build();

      await expect(
        svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, UNKNOWN_GUARDIAN, 'nobody@example.test', ctx),
      ).rejects.toThrow();

      expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });

    it('throws when the student carries no guardians at all', async () => {
      const { svc } = build({ guardians: [] });

      await expect(
        svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, 'a@example.test', ctx),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws for an email-less guardian when the guardianId is wrong — the imported-cohort case', async () => {
      // Every imported guardian in the pilot tenant has no email, so the fallback cannot save a
      // stale guardianId. This is the reachable production shape of the miss.
      const { svc, dynamoDBClient } = build({ guardians: [guardian({ email: undefined })] });

      await expect(
        svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, UNKNOWN_GUARDIAN, 'anything@example.test', ctx),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });

    it('does not put the guardian email in the error message', async () => {
      // The replaced warn log interpolated it; that site is tracked under #506.
      const { svc } = build();
      const email = 'private.address@example.test';

      await expect(
        svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, UNKNOWN_GUARDIAN, email, ctx),
      ).rejects.toThrow(expect.not.stringContaining(email) as any);
    });
  });

  it('still throws when the student does not exist', async () => {
    const { svc } = build({ student: null });

    await expect(
      svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, 'a@example.test', ctx),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  describe('operator route validation (CORE-3.B02)', () => {
    const principal = { ...ctx, role: 'TenantUser' as const };

    it('an unknown user is 400 UNKNOWN_USER and nothing is written', async () => {
      const { svc, dynamoDBClient } = build({ userExists: false });
      await expect(svc.linkGuardianToUser(STUDENT_ID, 'no-such-user', GUARDIAN_A, 'a@example.test', principal, 'school-1')).rejects.toMatchObject({
        status: 400,
        response: expect.objectContaining({ code: 'UNKNOWN_USER' }),
      });
      expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });

    it('a student of another school is 403 STUDENT_OTHER_SCHOOL, before the user lookup', async () => {
      const { svc, dynamoDBClient, identity } = build();
      await expect(svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, 'a@example.test', principal, 'school-2')).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({ code: 'STUDENT_OTHER_SCHOOL' }),
      });
      expect(identity.userExistsInTenant).not.toHaveBeenCalled();
      expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });

    it('the same school and a real user link as before', async () => {
      const { svc, dynamoDBClient } = build();
      await svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, 'a@example.test', principal, 'school-1');
      expect(written(dynamoDBClient)?.[0]).toMatchObject({ userId: NEW_USER_ID, hasPortalAccess: true });
    });

    it('TenantAdmin may link a student of any school, but still only to a real user', async () => {
      const { svc } = build({ userExists: false });
      await expect(svc.linkGuardianToUser(STUDENT_ID, 'x', GUARDIAN_A, 'a@example.test', ctx, 'school-2')).rejects.toMatchObject({ status: 400 });
    });

    it('the internal provisioning path (no guard school) is unchanged and makes no lookup', async () => {
      const { svc, identity } = build({ userExists: false });
      await svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, 'a@example.test', principal);
      expect(identity.userExistsInTenant).not.toHaveBeenCalled();
    });
  });

  describe('CORE-5.B03 — the link row is written in the same transaction', () => {
    const tx = (db: any) => db.transactWrite.mock.calls[0][1];
    beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadGuardianLinkGrant: 'on' } }); });
    afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

    it('acadGuardianLinkGrant off: the link writes no grant item (old behaviour)', async () => {
      delete process.env.CORE_FLAGS_JSON;
      const { svc, dynamoDBClient } = build();
      await svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, undefined, ctx);
      expect(tx(dynamoDBClient).map((i: any) => Object.keys(i)[0])).toEqual(['Update', 'Put']);
    });

    it('the grant item is dispatched after the transaction commits', async () => {
      const { svc, dynamoDBClient } = build();
      const real = (svc as any).outbox;
      (svc as any).outbox = { transactPut: (i: any) => real.transactPut(i), dispatch: jest.fn().mockResolvedValue(undefined) };
      await svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, undefined, ctx);
      const dispatched = (svc as any).outbox.dispatch.mock.calls.map((c: any[]) => c[0].kind);
      expect(dispatched).toEqual(['PORTAL_ACCESS_CHANGED']);
      expect(dynamoDBClient.transactWrite.mock.invocationCallOrder[0]).toBeLessThan((svc as any).outbox.dispatch.mock.invocationCallOrder[0]);
    });

    it('the student update is conditioned on the student existing and the link row is put beside it', async () => {
      const { svc, dynamoDBClient } = build();
      await svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, undefined, ctx);
      const [update, put, ...rest] = tx(dynamoDBClient);
      expect(update.Update).toMatchObject({
        TableName: 'edforge-academics-basic',
        Key: { tenantId: TENANT, entityKey: `STUDENT#${STUDENT_ID}` },
        ConditionExpression: expect.stringContaining('attribute_exists(entityKey)'),
      });
      expect(update.Update.ConditionExpression).toContain('#version');
      expect(put.Put.Item).toMatchObject({
        tenantId: TENANT,
        entityKey: `GUARDIAN_LINK#${NEW_USER_ID}#${STUDENT_ID}`,
        entityType: 'GUARDIAN_LINK',
        userId: NEW_USER_ID,
        studentId: STUDENT_ID,
        guardianId: GUARDIAN_A,
        schoolId: 'school-1',
        linkedBy: 'user-admin',
        linkedAt: expect.any(String),
      });
      // Lane H bug: the link also asks identity for this child's Parent grant, in the same transaction.
      expect(rest).toHaveLength(1);
      expect(rest[0].Put.Item).toMatchObject({
        kind: 'PORTAL_ACCESS_CHANGED',
        payload: { userId: NEW_USER_ID, studentId: STUDENT_ID, role: 'Parent', fromSchoolId: 'school-1', toSchoolId: 'school-1', linkedAt: expect.any(String) },
      });
      expect(rest[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    });

    it('relinking a guardian to another user deletes the old user\'s link row', async () => {
      const { svc, dynamoDBClient } = build({ guardians: [guardian({ userId: 'old-user', hasPortalAccess: true })] });
      await svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, undefined, ctx);
      expect(tx(dynamoDBClient)[2]).toEqual({
        Delete: { TableName: 'edforge-academics-basic', Key: { tenantId: TENANT, entityKey: `GUARDIAN_LINK#old-user#${STUDENT_ID}` } },
      });      // CORE-5.B14 — the old user's unlink is announced in the same transaction.
      expect(tx(dynamoDBClient)[3].Put.Item).toMatchObject({ kind: 'GUARDIAN_UNLINKED', payload: { userId: 'old-user', schoolId: 'school-1', studentId: STUDENT_ID } });
      expect(tx(dynamoDBClient)[4].Put.Item).toMatchObject({ kind: 'PORTAL_ACCESS_CHANGED', payload: { userId: NEW_USER_ID, studentId: STUDENT_ID } });
      // CORE-5.B05 — both users' cached parent scope is dropped.
      expect((svc as any).dataScopeService.invalidateScope.mock.calls).toEqual([[NEW_USER_ID, 'school-1'], ['old-user', 'school-1']]);
    });

    it('the old link row stays when another guardian of the student still names that user', async () => {
      const { svc, dynamoDBClient } = build({
        guardians: [guardian({ userId: 'old-user' }), guardian({ guardianId: GUARDIAN_B, email: 'b@example.test', userId: 'old-user' })],
      });
      await svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, undefined, ctx);
      expect(tx(dynamoDBClient).map((i: any) => Object.keys(i)[0])).toEqual(['Update', 'Put', 'Put']);
      expect(tx(dynamoDBClient)[2].Put.Item.kind).toBe('PORTAL_ACCESS_CHANGED');
    });

    it('relinking to the same user rewrites the row and deletes nothing', async () => {
      const { svc, dynamoDBClient } = build({ guardians: [guardian({ userId: NEW_USER_ID, hasPortalAccess: true })] });
      await svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, undefined, ctx);
      expect(tx(dynamoDBClient).map((i: any) => Object.keys(i)[0])).toEqual(['Update', 'Put', 'Put']);
      expect(tx(dynamoDBClient)[2].Put.Item.kind).toBe('PORTAL_ACCESS_CHANGED');
    });

    it('a failed transaction fails the call: no half-written link is reported as linked', async () => {
      const { svc, dynamoDBClient } = build();
      dynamoDBClient.transactWrite.mockRejectedValueOnce(Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException' }));
      await expect(svc.linkGuardianToUser(STUDENT_ID, NEW_USER_ID, GUARDIAN_A, undefined, ctx)).rejects.toThrow('Transaction cancelled');
    });
  });
});
