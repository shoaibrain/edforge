/**
 * CORE-5.B08 — the PROVISION_GUARDIAN_PORTAL handler: a verified job links
 * the account identity created or reused, with the link row and `linkStatus`,
 * in one write conditioned on the student version it read; a refusal is
 * recorded on the guardian as `failed:<code>`; a server error is retried.
 */
import { ForbiddenException, Logger } from '@nestjs/common';
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { newOutboxItem, type IdentityJobResult } from '@app/common-utils';
import { GuardianPortalProvisioner, LambdaIdentityJobs } from './guardian-portal-worker';
import { PROVISION_GUARDIAN_PORTAL } from './guardian-portal-provisioning';
import { captureEmf } from '../../../../test/emf-capture';

const T = 'tenant-a';
const G1 = '11111111-1111-4111-8111-111111111111';
const JOB = { tenantId: T, actorUserId: 'admin-1', scopes: ['guardian:provision'], issuedAt: '2026-11-17T00:00:00.000Z', signature: 'sig' };

const student = (guardian: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: 'STUDENT#s1', studentId: 's1', primarySchoolId: 'school-1', version: 7,
  guardians: [{ guardianId: G1, relationship: 'mother', firstName: 'Pat', lastName: 'Rai', email: 'pat@example.test', isPrimary: true, canPickup: true, hasPortalAccess: false, portalIntent: true, ...guardian }],
});
const item = (payload: Record<string, unknown> = {}) =>
  newOutboxItem(T, PROVISION_GUARDIAN_PORTAL, { studentId: 's1', guardianId: G1, schoolId: 'school-1', job: JOB, ...payload });

function build(row: Record<string, unknown> | null = student(), result: IdentityJobResult = { ok: true, userId: 'parent-1', reused: false, inviteSent: true }) {
  const jobClient = { kind: 'job' };
  const systemClient = { kind: 'system' };
  const ddb = {
    getTableName: () => 'edforge-academics-basic',
    getSystemClient: () => systemClient,
    getItem: jest.fn().mockResolvedValue(row),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ items: row ? [row] : [] }),
  };
  const jobs = { authorise: jest.fn().mockResolvedValue({ ctx: JOB, client: jobClient }) };
  const identity = { provisionGuardianPortal: jest.fn().mockResolvedValue(result) };
  const provisioner = new GuardianPortalProvisioner(ddb as never, jobs as never, identity);
  return { provisioner, ddb, jobs, identity, jobClient, systemClient };
}

describe('guardian portal provisioning worker (CORE-5.B08)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('a new account: one transaction links it (invited), writes the link row, conditioned on the version read', async () => {
    const { provisioner, ddb, jobs, identity, jobClient } = build();
    await expect(provisioner.handle(item())).resolves.toBe('invited');
    expect(jobs.authorise).toHaveBeenCalledWith(JOB, { scope: 'guardian:provision', schoolId: 'school-1', roles: ['Principal'] });
    expect(identity.provisionGuardianPortal).toHaveBeenCalledWith({
      version: 1, command: 'provisionGuardianPortal', job: JOB,
      input: { schoolId: 'school-1', studentId: 's1', guardianId: G1, email: 'pat@example.test', firstName: 'Pat', lastName: 'Rai' },
    });
    const [client, [update, put]] = ddb.transactWrite.mock.calls[0];
    expect(client).toBe(jobClient);
    expect(update.Update.ConditionExpression).toBe('attribute_exists(entityKey) AND #version = :v');
    expect(update.Update.ExpressionAttributeValues[':v']).toBe(7);
    expect(update.Update.ExpressionAttributeValues[':guardians'][0]).toMatchObject({ userId: 'parent-1', hasPortalAccess: true, linkStatus: 'invited' });
    expect(update.Update.ExpressionAttributeValues[':guardians'][0]).not.toHaveProperty('linkFailureCode');
    expect(put.Put.Item).toMatchObject({ entityKey: `GUARDIAN_LINK#parent-1#s1`, guardianId: G1, linkedBy: 'admin-1' });
  });

  it('a "no contact" mark added after the invitation was queued, on another child, stops it', async () => {
    const { provisioner, ddb, identity } = build();
    ddb.query.mockResolvedValue({ items: [student(), { guardians: [{ email: 'pat@example.test', contactRestricted: true }] }] });
    await expect(provisioner.handle(item())).resolves.toBe('failed');
    expect(identity.provisionGuardianPortal).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(ddb.updateItem.mock.calls[0][4][':guardians'][0]).toMatchObject({ linkStatus: 'failed', linkFailureCode: 'CONTACT_RESTRICTED' });
  });

  it('an account that already existed is linked', async () => {
    const { provisioner, ddb } = build(student({ linkStatus: 'failed', linkFailureCode: 'HTTP_409' }), { ok: true, userId: 'parent-1', reused: true, inviteSent: false });
    await expect(provisioner.handle(item())).resolves.toBe('linked');
    const g = ddb.transactWrite.mock.calls[0][1][0].Update.ExpressionAttributeValues[':guardians'][0];
    expect(g.linkStatus).toBe('linked');
    expect(g).not.toHaveProperty('linkFailureCode');
  });

  it.each([
    ['409', { ok: false, code: 'HTTP_409', status: 409, retryable: false }],
    ['403', { ok: false, code: 'JOB_ACTOR_REVOKED', status: 403, retryable: false }],
  ] as const)('identity %s → failed:<code> on the guardian, nothing linked', async (_s, result) => {
    const { provisioner, ddb } = build(student(), result);
    await expect(provisioner.handle(item())).resolves.toBe('failed');
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    const [, , key, , values, condition] = ddb.updateItem.mock.calls[0];
    expect(key).toBe('STUDENT#s1');
    expect(values[':guardians'][0]).toMatchObject({ linkStatus: 'failed', linkFailureCode: result.code });
    expect(values[':guardians'][0]).not.toHaveProperty('userId');
    expect(condition).toBe('attribute_exists(entityKey) AND #version = :v');
  });

  it('a retryable identity error throws so the outbox retries; nothing is written', async () => {
    const { provisioner, ddb } = build(student(), { ok: false, code: 'PARENT_ROLE_WRITE_FAILED', status: 500, retryable: true });
    await expect(provisioner.handle(item())).rejects.toThrow('PARENT_ROLE_WRITE_FAILED');
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('a refused job context or actor is recorded with the system client; identity is not asked', async () => {
    const { provisioner, ddb, jobs, identity, systemClient } = build();
    jobs.authorise.mockRejectedValueOnce(new ForbiddenException({ code: 'JOB_ACTOR_REVOKED' }));
    await expect(provisioner.handle(item())).resolves.toBe('failed');
    expect(identity.provisionGuardianPortal).not.toHaveBeenCalled();
    expect(ddb.updateItem.mock.calls[0][0]).toBe(systemClient);
    expect(ddb.updateItem.mock.calls[0][4][':guardians'][0]).toMatchObject({ linkStatus: 'failed', linkFailureCode: 'JOB_ACTOR_REVOKED' });
  });

  it('a job signed for another tenant than the item is refused', async () => {
    const { provisioner, jobs, identity } = build();
    jobs.authorise.mockResolvedValueOnce({ ctx: { ...JOB, tenantId: 'tenant-b' }, client: {} });
    await expect(provisioner.handle(item())).resolves.toBe('failed');
    expect(identity.provisionGuardianPortal).not.toHaveBeenCalled();
  });

  it('a guardian linked meanwhile is left alone', async () => {
    const { provisioner, identity, ddb } = build(student({ userId: 'someone', hasPortalAccess: true }));
    await expect(provisioner.handle(item())).resolves.toBe('already-linked');
    expect(identity.provisionGuardianPortal).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('a guardian without an email is failed:NO_EMAIL without asking identity', async () => {
    const { provisioner, identity, ddb } = build(student({ email: undefined }));
    const emf = captureEmf();
    try {
      await expect(provisioner.handle(item())).resolves.toBe('failed');
      expect(emf.of('GuardianProvisionFailed')).toEqual([expect.objectContaining({ Service: 'academics', code: 'NO_EMAIL' })]);
    } finally {
      emf.restore();
    }
    expect(identity.provisionGuardianPortal).not.toHaveBeenCalled();
    expect(ddb.updateItem.mock.calls[0][4][':guardians'][0]).toMatchObject({ linkFailureCode: 'NO_EMAIL' });
  });

  it('a student or guardian that is gone, or a malformed item, completes without writes', async () => {
    const gone = build(null);
    await expect(gone.provisioner.handle(item())).resolves.toBe('gone');
    const other = build();
    await expect(other.provisioner.handle(item({ guardianId: 'unknown' }))).resolves.toBe('gone');
    await expect(other.provisioner.handle({ ...item(), payload: { nope: true } })).resolves.toBe('gone');
    expect(other.ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('a lost race on the student version throws, so the outbox retries on a fresh read', async () => {
    const { provisioner, ddb } = build();
    ddb.transactWrite.mockRejectedValueOnce(Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException' }));
    await expect(provisioner.handle(item())).rejects.toThrow('Transaction cancelled');
  });
});

describe('LambdaIdentityJobs (CORE-5.B08)', () => {
  const req = { version: 1 as const, command: 'provisionGuardianPortal' as const, job: JOB, input: { schoolId: 'x', studentId: 'y', guardianId: 'g', email: 'e@example.test', firstName: 'Ab', lastName: 'Cd' } };

  it('invokes the named function with the request and returns its result', async () => {
    const send = jest.fn().mockResolvedValue({ Payload: Buffer.from(JSON.stringify({ ok: true, userId: 'u', reused: false, inviteSent: true })) });
    const jobs = new LambdaIdentityJobs({ IDENTITY_JOBS_FUNCTION_NAME: 'edforge-identity-basic-jobs' }, { send } as never);
    await expect(jobs.provisionGuardianPortal(req)).resolves.toEqual({ ok: true, userId: 'u', reused: false, inviteSent: true });
    const cmd = send.mock.calls[0][0];
    expect(cmd).toBeInstanceOf(InvokeCommand);
    expect(cmd.input.FunctionName).toBe('edforge-identity-basic-jobs');
    expect(JSON.parse(Buffer.from(cmd.input.Payload).toString())).toEqual(req);
  });

  it('a function error or a missing function name throws', async () => {
    const send = jest.fn().mockResolvedValue({ FunctionError: 'Unhandled', Payload: Buffer.from('{}') });
    await expect(new LambdaIdentityJobs({ IDENTITY_JOBS_FUNCTION_NAME: 'f' }, { send } as never).provisionGuardianPortal(req)).rejects.toThrow('Unhandled');
    await expect(new LambdaIdentityJobs({}, { send } as never).provisionGuardianPortal(req)).rejects.toThrow('IDENTITY_JOBS_FUNCTION_NAME');
  });
});
