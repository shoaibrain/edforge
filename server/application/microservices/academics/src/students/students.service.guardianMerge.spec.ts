/**
 * `StudentsService.updateStudent` — guardian merge on the update path (#503).
 *
 * The guardians branch SETs the whole array, so any field the client cannot
 * send is destroyed on every write. Two such fields exist:
 *
 *   - `userId` is absent from `guardianSchema` entirely. Zod strips it, the
 *     mapper whitelists it out, and `mapGuardianEntityToDto` never returns it,
 *     so the client cannot echo back what it was never given.
 *   - `hasPortalAccess` is `z.boolean().default(false)`, so Zod materialises
 *     `false` for a guardian the operator did not touch — indistinguishable
 *     from a deliberate revocation.
 *
 * Only `linkGuardianToUser` writes either one. Both are therefore server-owned
 * and must survive a PATCH that merely appends a guardian, which is the
 * ordinary Add Guardian action.
 *
 * The failure is silent and self-sealing: `resolveParentScope` matches on
 * `guardians.some(g => g.userId === userId)`, so a wiped `userId` empties the
 * parent's scope with no error — while `hasPortalAccess` staying true keeps the
 * badge green and hides the Grant Portal Access repair control.
 *
 * Harness mirrors students.service.emisIdUpdate.spec.ts — positional stubs, no DI.
 */

import { StudentsService } from './students.service';

const TENANT = 'tenant-a';
const STUDENT_ID = 'student-1';
const GUARDIAN_A = '11111111-1111-4111-8111-111111111111';
const GUARDIAN_B = '22222222-2222-4222-8222-222222222222';
const LINKED_USER_ID = 'auth-sub-aaaa-bbbb-cccc';

const ctx = {
  tenantId: TENANT,
  userId: 'user-admin',
  jwtToken: 'jwt',
  role: 'TenantAdmin' as const,
  username: 'admin',
};

/** A stored guardian as `linkGuardianToUser` leaves it. */
function storedGuardian(overrides: Record<string, any> = {}) {
  return {
    guardianId: GUARDIAN_A,
    relationship: 'father',
    firstName: 'Guardian',
    lastName: 'One',
    email: 'guardian.one@example.test',
    isPrimary: true,
    canPickup: true,
    hasPortalAccess: true,
    userId: LINKED_USER_ID,
    ...overrides,
  };
}

/** What the client PATCHes back — `guardianSchema` carries no `userId`. */
function payloadGuardian(overrides: Record<string, any> = {}) {
  return {
    guardianId: GUARDIAN_A,
    relationship: 'father' as const,
    firstName: 'Guardian',
    lastName: 'One',
    email: 'guardian.one@example.test',
    isPrimary: true,
    canPickup: true,
    // Zod's default materialises this even when the operator never touched it.
    hasPortalAccess: false,
    ...overrides,
  };
}

function build(opts: { guardians?: any[] } = {}) {
  const student = {
    studentId: STUDENT_ID,
    tenantId: TENANT,
    firstName: 'Test',
    lastName: 'Student',
    primarySchoolId: 'school-1',
    currentGradeLevel: '1',
    status: 'active',
    version: 1,
    guardians: opts.guardians ?? [storedGuardian()],
  };

  const dynamoDBClient: any = {
    getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
    getItem: jest.fn().mockResolvedValue(student),
    putItem: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    updateItem: jest.fn(async () => ({ ...student })),
    getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };

  const svc = new (StudentsService as any)(
    dynamoDBClient,
    {
      publishStudentCreated: jest.fn().mockResolvedValue(undefined),
      publishStudentUpdated: jest.fn().mockResolvedValue(undefined),
    },
    { getSchool: jest.fn().mockResolvedValue({ schoolId: 'school-1' }) },
    { generateStudentUniqueId: jest.fn() },
    { invalidateScope: jest.fn() },
    {} as any,
    {} as any,
  );

  svc.findByEmisStudentId = jest.fn().mockResolvedValue(null);
  svc.toStudentResponse = jest.fn((s: any) => s);

  return { svc, dynamoDBClient };
}

/** The `:guardians` value the service handed to DynamoDB. */
function writtenGuardians(dynamoDBClient: any): any[] | undefined {
  const call = dynamoDBClient.updateItem.mock.calls[0];
  return call?.[4]?.[':guardians'];
}

describe('updateStudent — guardian merge (#503)', () => {
  describe('appending a guardian (the Add Guardian action)', () => {
    const appendPayload = [
      payloadGuardian(),
      {
        relationship: 'mother' as const,
        firstName: 'Guardian',
        lastName: 'Two',
        isPrimary: false,
        canPickup: true,
        hasPortalAccess: false,
      },
    ];

    it('preserves userId on the guardian already on the record', async () => {
      // The falsifier from the production reproduction: userId still present
      // after an ordinary append.
      const { svc, dynamoDBClient } = build();
      await svc.updateStudent(STUDENT_ID, { guardians: appendPayload }, ctx);

      const written = writtenGuardians(dynamoDBClient)!;
      expect(written.find(g => g.guardianId === GUARDIAN_A).userId).toBe(LINKED_USER_ID);
    });

    it('preserves hasPortalAccess against the Zod default', async () => {
      // The payload says false only because the schema defaults it there.
      const { svc, dynamoDBClient } = build();
      await svc.updateStudent(STUDENT_ID, { guardians: appendPayload }, ctx);

      const written = writtenGuardians(dynamoDBClient)!;
      expect(written.find(g => g.guardianId === GUARDIAN_A).hasPortalAccess).toBe(true);
    });

    it('still adds the new guardian, with a generated id', async () => {
      const { svc, dynamoDBClient } = build();
      await svc.updateStudent(STUDENT_ID, { guardians: appendPayload }, ctx);

      const written = writtenGuardians(dynamoDBClient)!;
      expect(written).toHaveLength(2);
      const added = written.find(g => g.lastName === 'Two');
      expect(added.guardianId).toEqual(expect.any(String));
      expect(added.guardianId).not.toBe(GUARDIAN_A);
    });

    it('does not invent a portal link for the newly added guardian', async () => {
      const { svc, dynamoDBClient } = build();
      await svc.updateStudent(STUDENT_ID, { guardians: appendPayload }, ctx);

      const added = writtenGuardians(dynamoDBClient)!.find(g => g.lastName === 'Two');
      expect(added.userId).toBeUndefined();
      expect(added.hasPortalAccess).toBe(false);
    });
  });

  describe('server-owned fields are not client-writable', () => {
    it('does not grant portal access from the payload alone', async () => {
      // A green badge with no userId is the self-sealing state that hides the
      // Grant Portal Access control. Granting runs through linkGuardianToUser.
      const { svc, dynamoDBClient } = build({
        guardians: [storedGuardian({ hasPortalAccess: false, userId: undefined })],
      });

      await svc.updateStudent(
        STUDENT_ID,
        { guardians: [payloadGuardian({ hasPortalAccess: true })] },
        ctx,
      );

      const written = writtenGuardians(dynamoDBClient)!;
      expect(written[0].hasPortalAccess).toBe(false);
    });

    it('writes no userId key for a guardian that never had one', async () => {
      const { svc, dynamoDBClient } = build({
        guardians: [storedGuardian({ hasPortalAccess: false, userId: undefined })],
      });

      await svc.updateStudent(STUDENT_ID, { guardians: [payloadGuardian()] }, ctx);

      expect(writtenGuardians(dynamoDBClient)![0]).not.toHaveProperty('userId');
    });
  });

  describe('everything else about the branch is unchanged', () => {
    it('still drops a guardian the payload omits', async () => {
      // Delete semantics are the reason this is a SET and must survive.
      const { svc, dynamoDBClient } = build({
        guardians: [storedGuardian(), storedGuardian({ guardianId: GUARDIAN_B, userId: undefined })],
      });

      await svc.updateStudent(STUDENT_ID, { guardians: [payloadGuardian()] }, ctx);

      const written = writtenGuardians(dynamoDBClient)!;
      expect(written).toHaveLength(1);
      expect(written[0].guardianId).toBe(GUARDIAN_A);
    });

    it('still persists ordinary operator edits on a matched guardian', async () => {
      const { svc, dynamoDBClient } = build();

      await svc.updateStudent(
        STUDENT_ID,
        { guardians: [payloadGuardian({ phone: '9800000000', occupation: 'Teacher' })] },
        ctx,
      );

      const written = writtenGuardians(dynamoDBClient)!;
      expect(written[0].phone).toBe('9800000000');
      expect(written[0].occupation).toBe('Teacher');
      expect(written[0].userId).toBe(LINKED_USER_ID);
    });

    // #514 — the schema and mapper default an omitted flag to false; the
    // service still makes the first guardian primary when nobody is.
    it('makes the first guardian primary when no guardian is marked primary', async () => {
      const { svc, dynamoDBClient } = build({ guardians: [] });

      await svc.updateStudent(
        STUDENT_ID,
        {
          guardians: [
            {
              relationship: 'guardian' as const,
              firstName: 'Only',
              lastName: 'One',
              canPickup: true,
              hasPortalAccess: false,
            },
            {
              relationship: 'mother' as const,
              firstName: 'Second',
              lastName: 'One',
              isPrimary: false,
              canPickup: true,
              hasPortalAccess: false,
            },
          ],
        },
        ctx,
      );

      const written = writtenGuardians(dynamoDBClient)!;
      expect(written.map((g) => g.isPrimary)).toEqual([true, false]);
    });

    it('keeps an explicit primary and does not add a second one', async () => {
      const { svc, dynamoDBClient } = build({ guardians: [] });

      await svc.updateStudent(
        STUDENT_ID,
        {
          guardians: [
            { relationship: 'father' as const, firstName: 'A', lastName: 'B', isPrimary: false, canPickup: true, hasPortalAccess: false },
            { relationship: 'mother' as const, firstName: 'C', lastName: 'D', isPrimary: true, canPickup: true, hasPortalAccess: false },
          ],
        },
        ctx,
      );

      expect(writtenGuardians(dynamoDBClient)!.map((g) => g.isPrimary)).toEqual([false, true]);
    });

    it('leaves guardians alone for a patch that does not carry them', async () => {
      const { svc, dynamoDBClient } = build();
      await svc.updateStudent(STUDENT_ID, { firstName: 'Renamed' }, ctx);

      expect(writtenGuardians(dynamoDBClient)).toBeUndefined();
    });
  });
});

describe('updateStudent — removing a linked guardian removes its link row (CORE-5.B03)', () => {
  const linkKey = (userId: string) => ({ tenantId: TENANT, entityKey: `GUARDIAN_LINK#${userId}#${STUDENT_ID}` });

  it('the student update and the link-row delete are one transaction, the update conditioned on the student existing', async () => {
    const other = storedGuardian({ guardianId: GUARDIAN_B, userId: undefined, hasPortalAccess: false, email: 'b@example.test' });
    const { svc, dynamoDBClient } = build({ guardians: [storedGuardian(), other] });
    await svc.updateStudent(STUDENT_ID, { guardians: [payloadGuardian({ guardianId: GUARDIAN_B, email: 'b@example.test' })] }, ctx);

    expect(dynamoDBClient.updateItem).not.toHaveBeenCalled();
    const [items] = [dynamoDBClient.transactWrite.mock.calls[0][1]];
    expect(items[0].Update).toMatchObject({
      Key: { tenantId: TENANT, entityKey: `STUDENT#${STUDENT_ID}` },
      ConditionExpression: expect.stringMatching(/attribute_exists\(entityKey\).*#version/),
    });
    expect(items[0].Update.ExpressionAttributeValues[':guardians'].map((g: any) => g.guardianId)).toEqual([GUARDIAN_B]);
    expect(items[1]).toEqual({ Delete: { TableName: 'edforge-academics-basic', Key: linkKey(LINKED_USER_ID) } });
    // CORE-5.B14 — the unlink is announced by an outbox item in the same transaction.
    expect(items).toHaveLength(3);
    expect(items[2].Put).toMatchObject({
      ConditionExpression: 'attribute_not_exists(entityKey)',
      Item: { kind: 'GUARDIAN_UNLINKED', payload: { userId: LINKED_USER_ID, schoolId: 'school-1', studentId: STUDENT_ID } },
    });
    expect(dynamoDBClient.getItem).toHaveBeenLastCalledWith(expect.anything(), TENANT, `STUDENT#${STUDENT_ID}`, true);    expect((svc as any).dataScopeService.invalidateScope).toHaveBeenCalledWith(LINKED_USER_ID, 'school-1');
  });

  it('the link row stays when a remaining guardian still names the same user', async () => {
    const twin = storedGuardian({ guardianId: GUARDIAN_B, email: 'b@example.test' });
    const { svc, dynamoDBClient } = build({ guardians: [storedGuardian(), twin] });
    await svc.updateStudent(STUDENT_ID, { guardians: [payloadGuardian({ guardianId: GUARDIAN_B, email: 'b@example.test' })] }, ctx);
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    expect(dynamoDBClient.updateItem).toHaveBeenCalledTimes(1);
  });

  it('removing a guardian that was never linked is the plain update, as before', async () => {
    const other = storedGuardian({ guardianId: GUARDIAN_B, userId: undefined, hasPortalAccess: false, email: 'b@example.test' });
    const { svc, dynamoDBClient } = build({ guardians: [storedGuardian(), other] });
    await svc.updateStudent(STUDENT_ID, { guardians: [payloadGuardian()] }, ctx);
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('a failed transaction fails the update', async () => {
    const { svc, dynamoDBClient } = build({ guardians: [storedGuardian()] });
    dynamoDBClient.transactWrite.mockRejectedValueOnce(new Error('Transaction cancelled'));
    await expect(svc.updateStudent(STUDENT_ID, { guardians: [] }, ctx)).rejects.toThrow('Transaction cancelled');
  });
});

describe('updateStudent — the "no contact" mark is cleared only by saying so', () => {
  const marked = () => [storedGuardian({ contactRestricted: true, userId: undefined, hasPortalAccess: false })];
  const save = async (guardian: Record<string, unknown>) => {
    const { svc, dynamoDBClient } = build({ guardians: marked() });
    await svc.updateStudent(STUDENT_ID, { guardians: [guardian] }, ctx);
    return writtenGuardians(dynamoDBClient)![0];
  };

  it('a save that leaves the field out keeps the mark', async () => {
    expect((await save(payloadGuardian({ firstName: 'Renamed' }))).contactRestricted).toBe(true);
  });

  it.each([
    ['without an id', { guardianId: undefined }],
    ['with an id the record does not have', { guardianId: GUARDIAN_B }],
  ])('the same person sent back %s keeps the mark', async (_n, extra) => {
    expect((await save(payloadGuardian(extra))).contactRestricted).toBe(true);
  });

  it('someone else added in their place is not marked', async () => {
    const other = payloadGuardian({ guardianId: undefined, relationship: 'mother', firstName: 'Other', email: 'other@example.test' });
    expect((await save(other)).contactRestricted).toBeUndefined();
  });

  it('an explicit false clears it', async () => {
    expect((await save(payloadGuardian({ contactRestricted: false }))).contactRestricted).toBeFalsy();
  });
});

describe('updateStudent — a linked guardian’s email belongs to their account', () => {
  const save = (stored: Record<string, unknown>, email: string, accountStatus?: string, sharedLogin?: string) => {
    const { svc, dynamoDBClient } = build({ guardians: [storedGuardian({ userId: 'user-1', email: 'old@example.test', ...stored })] });
    svc.identityClient.lookupSchoolUser = jest.fn(async () => {
      if (!accountStatus) throw new Error('unavailable');
      return { userId: 'user-1', accountStatus };
    });
    svc.identityClient.lookupByEmail = jest.fn().mockResolvedValue(null);
    if (sharedLogin) {
      svc.contactsService = {
        enabled: jest.fn().mockResolvedValue(true),
        loadContact: jest.fn().mockResolvedValue({ contactId: 'c-1', loginUserId: sharedLogin }),
        linkedRows: jest.fn().mockResolvedValue([]),
      };
    }
    return { done: svc.updateStudent(STUDENT_ID, { guardians: [payloadGuardian({ email })] }, ctx), dynamoDBClient };
  };
  const refused = { response: { code: 'CONTACT_EMAIL_ACCOUNT_OWNED' } };

  it('refuses once the guardian has signed in, whatever the link status says', async () => {
    const { done, dynamoDBClient } = save({ linkStatus: 'invited' }, 'new@example.test', 'active');
    await expect(done).rejects.toMatchObject(refused);
    expect(dynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('refuses on a sibling row with no login of its own when the shared contact has one', async () => {
    await expect(save({ userId: undefined, contactId: 'c-1' }, 'new@example.test', 'active', 'user-1').done).rejects.toMatchObject(refused);
  });

  it('refuses when identity cannot say', async () => {
    await expect(save({ linkStatus: 'invited' }, 'new@example.test').done).rejects.toMatchObject(refused);
  });

  it('takes the same address in another case, and a correction to an invitation not yet taken up', async () => {
    await expect(save({}, 'OLD@example.test', 'active').done).resolves.toBeDefined();
    await expect(save({ linkStatus: 'invited' }, 'new@example.test', 'invited').done).resolves.toBeDefined();
  });
});
