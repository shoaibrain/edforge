/**
 * CORE-5.B11 (GP-01 remediation) — repairing a guardian's portal link:
 * missing → linked, already linked → no change, no account → invited (or
 * queued), stale id → replaced, refusals recorded as failed:<code>.
 */
import { ForbiddenException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { StudentsService } from './students.service';
import { captureEmf } from '../../../../test/emf-capture';

const T = 'tenant-a';
const G1 = '11111111-1111-4111-8111-111111111111';
const ctx = { tenantId: T, userId: 'admin-1', jwtToken: 'jwt', role: 'TenantAdmin' as const, username: 'admin' };

function build(guardian: Record<string, unknown> = {}, lookup: { userId: string; accountStatus: string } | null = null) {
  const student = {
    tenantId: T, entityKey: 'STUDENT#s1', studentId: 's1', primarySchoolId: 'school-1', version: 4,
    guardians: [{ guardianId: G1, relationship: 'mother', firstName: 'Pat', lastName: 'Rai', email: 'Pat@Example.test', isPrimary: true, canPickup: true, hasPortalAccess: false, ...guardian }],
  };
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(student),
    putItem: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn().mockResolvedValue(undefined),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ items: [] }),
    getSystemClient: () => ({}),
    getTableName: () => 'edforge-academics-basic',
  };
  const identityClient = {
    lookupSchoolUser: jest.fn().mockResolvedValue(lookup),
    createParentAccount: jest.fn().mockResolvedValue({ userId: lookup?.userId ?? 'new-user', reused: !!lookup, inviteSent: !lookup }),
  };
  const dataScope = { invalidateScope: jest.fn() };
  const svc = new (StudentsService as any)(dynamoDBClient, {}, identityClient, {}, dataScope, {}, {});
  const dispatch = jest.fn().mockResolvedValue(undefined);
  svc.outbox = { transactPut: (item: unknown) => ({ Put: { Item: item } }), dispatch };
  return { svc, dynamoDBClient, identityClient, dataScope, dispatch };
}

const tx = (db: { transactWrite: jest.Mock }) => db.transactWrite.mock.calls[0][1];

describe('repairGuardianLink (CORE-5.B11)', () => {
  it('gives no login to a guardian marked "no contact" on another child, and records why', async () => {
    const { svc, dynamoDBClient, identityClient } = build();
    dynamoDBClient.query.mockResolvedValue({ items: [{ guardians: [{ email: 'pat@example.test', contactRestricted: true }] }] });
    await expect(svc.repairGuardianLink('s1', G1, { tenantId: T, userId: 'u', jwtToken: 'j', role: 'TenantAdmin' }))
      .resolves.toMatchObject({ linkStatus: 'failed', linkFailureCode: 'CONTACT_RESTRICTED' });
    expect(identityClient.lookupSchoolUser).not.toHaveBeenCalled();
    expect(identityClient.createParentAccount).not.toHaveBeenCalled();
  });

  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => { jest.restoreAllMocks(); delete process.env.CORE_FLAGS_JSON; delete process.env.JOB_CONTEXT_KEY; });

  it('missing → linked: the existing account is reused and linked, conditioned on the version read', async () => {
    const { svc, dynamoDBClient, identityClient } = build({ hasPortalAccess: true }, { userId: 'parent-1', accountStatus: 'active' });
    await expect(svc.repairGuardianLink('s1', G1, ctx)).resolves.toEqual({ guardianId: G1, linkStatus: 'linked', reused: true });
    expect(identityClient.lookupSchoolUser).toHaveBeenCalledWith('school-1', 'pat@example.test', expect.objectContaining({ tenantId: T, jwtToken: 'jwt' }));
    expect(identityClient.createParentAccount.mock.calls[0][0]).toMatchObject({ email: 'pat@example.test', schoolId: 'school-1', studentId: 's1', guardianId: G1 });
    const [update, put] = tx(dynamoDBClient);
    expect(update.Update.ExpressionAttributeValues[':v']).toBe(4);
    expect(update.Update.ExpressionAttributeValues[':guardians'][0]).toMatchObject({ userId: 'parent-1', hasPortalAccess: true, linkStatus: 'linked' });
    expect(put.Put.Item.entityKey).toBe('GUARDIAN_LINK#parent-1#s1');
  });

  it('already linked to the account with that email → no change to the student; the link row is ensured', async () => {
    const { svc, dynamoDBClient, identityClient } = build({ userId: 'parent-1', hasPortalAccess: true, linkStatus: 'linked' }, { userId: 'parent-1', accountStatus: 'active' });
    await expect(svc.repairGuardianLink('s1', G1, ctx)).resolves.toEqual({ guardianId: G1, linkStatus: 'linked', reused: true });
    expect(identityClient.createParentAccount).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    expect(dynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(dynamoDBClient.putItem).toHaveBeenCalledWith({}, expect.objectContaining({ entityKey: 'GUARDIAN_LINK#parent-1#s1' }), 'attribute_not_exists(entityKey)');
  });

  it('already linked and the row exists: repeating is safe', async () => {
    const { svc, dynamoDBClient } = build({ userId: 'parent-1' }, { userId: 'parent-1', accountStatus: 'active' });
    dynamoDBClient.putItem.mockRejectedValueOnce(Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' }));
    await expect(svc.repairGuardianLink('s1', G1, ctx)).resolves.toMatchObject({ linkStatus: 'linked' });
  });

  it('no account and no job-context key → created inline and the guardian invited', async () => {
    const { svc, dynamoDBClient } = build({ portalIntent: true });
    await expect(svc.repairGuardianLink('s1', G1, ctx)).resolves.toEqual({ guardianId: G1, linkStatus: 'invited', reused: false });
    expect(tx(dynamoDBClient)[0].Update.ExpressionAttributeValues[':guardians'][0]).toMatchObject({ userId: 'new-user', linkStatus: 'invited' });
  });

  it('a stale userId is replaced by the account with the guardian\'s email, and its link row removed', async () => {
    const { svc, dynamoDBClient, dataScope } = build({ userId: 'stale-user', hasPortalAccess: true }, { userId: 'parent-1', accountStatus: 'active' });
    await expect(svc.repairGuardianLink('s1', G1, ctx)).resolves.toMatchObject({ linkStatus: 'linked' });
    const items = tx(dynamoDBClient);
    expect(items[0].Update.ExpressionAttributeValues[':guardians'][0].userId).toBe('parent-1');
    expect(items[2]).toEqual({ Delete: { TableName: 'edforge-academics-basic', Key: { tenantId: T, entityKey: 'GUARDIAN_LINK#stale-user#s1' } } });
    expect(items[3].Put.Item).toMatchObject({ kind: 'GUARDIAN_UNLINKED', payload: { userId: 'stale-user', schoolId: 'school-1', studentId: 's1' } });
    expect(dataScope.invalidateScope).toHaveBeenCalledWith('stale-user', 'school-1');
  });

  it('no account: provisioning is queued, the stale link cleared, and the guardian reads missing', async () => {
    process.env.JOB_CONTEXT_KEY = 'k';
    const { svc, dynamoDBClient, identityClient, dispatch } = build({ userId: 'stale-user' });
    await expect(svc.repairGuardianLink('s1', G1, ctx)).resolves.toEqual({ guardianId: G1, linkStatus: 'missing' });
    expect(identityClient.createParentAccount).not.toHaveBeenCalled();
    const items = tx(dynamoDBClient);
    const g = items[0].Update.ExpressionAttributeValues[':guardians'][0];
    expect(g).toMatchObject({ portalIntent: true, hasPortalAccess: false });
    expect(g).not.toHaveProperty('userId');
    expect(items[1].Delete.Key.entityKey).toBe('GUARDIAN_LINK#stale-user#s1');
    expect(items[2].Put.Item).toMatchObject({ kind: 'PROVISION_GUARDIAN_PORTAL', payload: { studentId: 's1', guardianId: G1, schoolId: 'school-1' } });
    expect(items[3].Put.Item).toMatchObject({ kind: 'GUARDIAN_UNLINKED', payload: { userId: 'stale-user', schoolId: 'school-1', studentId: 's1' } });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no email', { email: undefined }, null, 'NO_EMAIL'],
    ['a disabled account', {}, { userId: 'p', accountStatus: 'suspended' }, 'ACCOUNT_DISABLED'],
  ])('%s → failed:<code>, recorded on the guardian', async (_n, guardian, lookup, code) => {
    const { svc, dynamoDBClient, identityClient } = build(guardian, lookup);
    const emf = captureEmf();
    try {
      await expect(svc.repairGuardianLink('s1', G1, ctx)).resolves.toEqual({ guardianId: G1, linkStatus: 'failed', linkFailureCode: code });
      expect(emf.of('GuardianLinkFailed')).toEqual([expect.objectContaining({ Service: 'academics', code })]);
    } finally {
      emf.restore();
    }
    expect(identityClient.createParentAccount).not.toHaveBeenCalled();
    expect(dynamoDBClient.updateItem.mock.calls[0][4][':guardians'][0]).toMatchObject({ linkStatus: 'failed', linkFailureCode: code });
    expect(dynamoDBClient.updateItem.mock.calls[0][5]).toBe('attribute_exists(entityKey) AND #version = :v');
  });

  it('identity refuses the account (4xx) → failed:<code>; a 5xx is 503 and records nothing', async () => {
    const a = build();
    a.identityClient.createParentAccount.mockRejectedValueOnce({ response: { status: 403, data: { code: 'DELEGATION_REFUSED' } } });
    await expect(a.svc.repairGuardianLink('s1', G1, ctx)).resolves.toMatchObject({ linkStatus: 'failed', linkFailureCode: 'DELEGATION_REFUSED' });
    const b = build();
    b.identityClient.createParentAccount.mockRejectedValueOnce({ response: { status: 502 } });
    await expect(b.svc.repairGuardianLink('s1', G1, ctx)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(b.dynamoDBClient.updateItem).not.toHaveBeenCalled();
  });

  it('a refused lookup is passed through; an unknown guardian or student is 404', async () => {
    const a = build();
    a.identityClient.lookupSchoolUser.mockRejectedValueOnce(new ForbiddenException({ code: 'REPAIR_LINK_FORBIDDEN' }));
    await expect(a.svc.repairGuardianLink('s1', G1, ctx)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(build().svc.repairGuardianLink('s1', 'nope', ctx)).rejects.toMatchObject({ status: 404 });
    const c = build();
    c.dynamoDBClient.getItem.mockResolvedValueOnce(null);
    await expect(c.svc.repairGuardianLink('s1', G1, ctx)).rejects.toMatchObject({ status: 404 });
  });

  describe('POL-08 (CORE-5.B13)', () => {
    const principal = { ...ctx, userId: 'principal-1', role: 'TenantUser' as const };

    it('a Principal\'s repair is queued for the worker, even when the account exists', async () => {
      process.env.JOB_CONTEXT_KEY = 'k';
      const { svc, dynamoDBClient, identityClient, dispatch } = build({}, { userId: 'parent-1', accountStatus: 'active' });
      await expect(svc.repairGuardianLink('s1', G1, principal)).resolves.toEqual({ guardianId: G1, linkStatus: 'missing' });
      expect(identityClient.createParentAccount).not.toHaveBeenCalled();
      expect(tx(dynamoDBClient).at(-1).Put.Item).toMatchObject({ kind: 'PROVISION_GUARDIAN_PORTAL', payload: { job: expect.objectContaining({ actorUserId: 'principal-1' }) } });
      expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('TenantAdmin repairs inline', async () => {
      const { svc, identityClient } = build({}, { userId: 'parent-1', accountStatus: 'active' });
      await expect(svc.repairGuardianLink('s1', G1, ctx)).resolves.toMatchObject({ linkStatus: 'linked' });
      expect(identityClient.createParentAccount).toHaveBeenCalledTimes(1);
    });
  });
});
