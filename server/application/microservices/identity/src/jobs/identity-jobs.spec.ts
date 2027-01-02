/**
 * CORE-5.B08 — the identity jobs function: it verifies the signed job context
 * and the actor before it runs `createParentAccount`, runs it in the job's
 * tenant scope, records the people audit row, and turns refusals into
 * results the academics worker records (or retries, for a server error).
 */
import { BadRequestException, ConflictException, ForbiddenException, InternalServerErrorException } from '@nestjs/common';
import { signJobContext, type ProvisionGuardianPortalJob } from '@app/common-utils';
import { createIdentityJobsHandler } from './identity-jobs';
import { jobTenant } from '../common/job-scope';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { UsersService } from '../users/users.service';
import { LOGIN_REISSUE_FOLLOW_UP, LOGIN_REISSUE_STRAGGLERS, LoginReissueService } from '../users/login-reissue.service';
import { StaffLifecycleService } from '../staff/staff-lifecycle.service';
import { STAFF_LEAVE_DECIDED, StaffLeaveDecidedPublisher } from '../leave/leave-decided';
import { REPAIR_ACTOR, isRepairStaffLifecycleJob } from '../staff/staff-lifecycle-repair';
import { captureEmf } from '../../../../test/emf-capture';

const KEY = 'identity-jobs-test-key';
const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const SCHOOL = 'bbbbbbbb-0000-4000-8000-000000000001';
const STUDENT = 'cccccccc-0000-4000-8000-000000000001';
const ADMIN = 'admin-1';

const job = (over: { scopes?: string[]; tenantId?: string } = {}) =>
  signJobContext({ tenantId: over.tenantId ?? T, actorUserId: ADMIN, scopes: over.scopes ?? ['guardian:provision'] }, KEY);
const request = (over: Partial<ProvisionGuardianPortalJob> = {}): ProvisionGuardianPortalJob => ({
  version: 1,
  command: 'provisionGuardianPortal',
  job: job(),
  input: { schoolId: SCHOOL, studentId: STUDENT, guardianId: 'g1', email: 'parent@example.test', firstName: 'Pat', lastName: 'Rai' },
  ...over,
});

function build(rows: Record<string, Record<string, unknown>> = { [`USER#${ADMIN}`]: { globalRole: 'TenantAdmin', status: 'active', email: 'admin@example.test' } }) {
  const scopes: (string | undefined)[] = [];
  const put = jest.fn().mockResolvedValue(undefined);
  const ddb = {
    getClient: jest.fn(async () => { scopes.push(jobTenant()); return {}; }),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
    putItem: put,
  };
  const users = { createParentAccount: jest.fn().mockResolvedValue({ userId: 'parent-1', reused: false, inviteSent: true }) };
  const app = { get: (token: unknown) => (token === DynamoDBClientService ? ddb : token === UsersService ? users : undefined) };
  const handler = createIdentityJobsHandler({ getApp: async () => app as never, env: { JOB_CONTEXT_KEY: KEY } });
  return { handler, ddb, users, put, scopes };
}

describe('identity jobs: provisionGuardianPortal (CORE-5.B08)', () => {
  it('creates the account as the job\'s actor, in the job\'s tenant scope, and records the audit row', async () => {
    const { handler, users, put, scopes } = build();
    await expect(handler(request())).resolves.toEqual({ ok: true, userId: 'parent-1', reused: false, inviteSent: true });
    expect(users.createParentAccount).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'parent@example.test', schoolId: SCHOOL, studentId: STUDENT, guardianId: 'g1' }),
      expect.objectContaining({ tenantId: T, userId: ADMIN, globalRole: 'TenantAdmin', jwtToken: '' }),
    );
    expect(scopes.every((s) => s === T)).toBe(true);
    expect(put.mock.calls[0][1]).toMatchObject({
      action: 'GUARDIAN_PORTAL_PROVISIONED', actor: { userId: ADMIN, kind: 'user' },
      subject: { userId: 'parent-1', schoolId: SCHOOL, studentId: STUDENT }, after: { reused: false, inviteSent: true },
    });
  });

  it('a reused account reports reused and no invitation', async () => {
    const { handler, users } = build();
    users.createParentAccount.mockResolvedValueOnce({ userId: 'parent-1', reused: true, inviteSent: false });
    await expect(handler(request())).resolves.toMatchObject({ ok: true, reused: true, inviteSent: false });
  });

  it.each([
    ['a malformed request', { command: 'deleteEverything' } as never, 'MALFORMED_JOB', 400],
    ['an invalid guardian', { input: { schoolId: SCHOOL, studentId: STUDENT, email: 'not-an-email', firstName: 'P', lastName: 'R' } } as never, 'INVALID_GUARDIAN', 400],
    ['a context without the scope', { job: job({ scopes: ['other:thing'] }) }, 'JOB_CONTEXT_REFUSED', 403],
    ['a tampered context', { job: { ...job(), tenantId: 'other-tenant' } }, 'JOB_CONTEXT_REFUSED', 403],
  ])('%s is refused, not retried, and creates nothing', async (_name, over, code, status) => {
    const { handler, users } = build();
    await expect(handler(request(over))).resolves.toEqual({ ok: false, code, status, retryable: false });
    expect(users.createParentAccount).not.toHaveBeenCalled();
  });

  it('no key configured is a retryable server error', async () => {
    const { users } = build();
    const handler = createIdentityJobsHandler({ getApp: async () => ({ get: () => users }) as never, env: {} });
    await expect(handler(request())).resolves.toEqual({ ok: false, code: 'JOB_CONTEXT_KEY_MISSING', status: 500, retryable: true });
  });

  it('POL-08 (5.B13): an active Principal of the school may provision', async () => {
    const principalRows = {
      [`USER#${ADMIN}`]: { globalRole: 'TenantUser', status: 'active' },
      [`USER#${ADMIN}#ROLE#${SCHOOL}`]: { role: 'Principal', roles: ['Principal'], isActive: true },
    };
    await expect(build(principalRows).handler(request())).resolves.toMatchObject({ ok: true, userId: 'parent-1' });
  });

  it('an actor who is no longer TenantAdmin is refused', async () => {
    const { handler, users } = build({ [`USER#${ADMIN}`]: { globalRole: 'TenantUser', status: 'active' } });
    await expect(handler(request())).resolves.toEqual({ ok: false, code: 'JOB_ACTOR_REVOKED', status: 403, retryable: false });
    expect(users.createParentAccount).not.toHaveBeenCalled();
  });

  it('identity 409 and 403 are recorded failures; a 500 is retryable; anything else throws', async () => {
    const { handler, users } = build();
    users.createParentAccount.mockRejectedValueOnce(new ConflictException('exists'));
    const emf = captureEmf();
    try {
      await expect(handler(request())).resolves.toEqual({ ok: false, code: 'HTTP_409', status: 409, retryable: false });
      expect(emf.of('GuardianProvisionRefused')).toEqual([expect.objectContaining({ Service: 'identity', code: 'HTTP_409' })]);
    } finally {
      emf.restore();
    }
    users.createParentAccount.mockRejectedValueOnce(new ForbiddenException({ code: 'DELEGATION_REFUSED' }));
    await expect(handler(request())).resolves.toEqual({ ok: false, code: 'DELEGATION_REFUSED', status: 403, retryable: false });
    users.createParentAccount.mockRejectedValueOnce(new InternalServerErrorException({ code: 'PARENT_ROLE_WRITE_FAILED' }));
    await expect(handler(request())).resolves.toEqual({ ok: false, code: 'PARENT_ROLE_WRITE_FAILED', status: 500, retryable: true });
    users.createParentAccount.mockRejectedValueOnce(new Error('Rate exceeded'));
    await expect(handler(request())).rejects.toThrow('Rate exceeded');
  });

  it('a placeholder guardian email is a skipped provisioning, not a permissions failure: no IamFailure-feeding metric', async () => {
    const { handler, users } = build();
    users.createParentAccount.mockRejectedValueOnce(new BadRequestException({ code: 'EMAIL_NOT_DELIVERABLE' }));
    const emf = captureEmf();
    try {
      await expect(handler(request())).resolves.toEqual({ ok: false, code: 'EMAIL_NOT_DELIVERABLE', status: 400, retryable: false });
      expect(emf.of('GuardianProvisionSkipped')).toEqual([expect.objectContaining({ Service: 'identity', code: 'EMAIL_NOT_DELIVERABLE' })]);
      expect(emf.of('GuardianProvisionRefused')).toEqual([]);
    } finally {
      emf.restore();
    }
  });

  it('CORE-6.B04: { outboxSweep: true } delivers due staff account effects, each in its own tenant scope', async () => {
    const item = {
      tenantId: T, entityKey: 'OUTBOX#o1', entityType: 'OUTBOX', outboxId: 'o1', kind: 'STAFF_ACCOUNT_EFFECTS', status: 'pending', attempts: 0,
      createdAt: '2026-11-17T00:00:00.000Z', nextAttemptAt: '2026-11-17T00:00:00.000Z',
      payload: { staffId: 's1', userId: 'u9', effects: ['end_sessions'], disabledStatus: 'inactive', reason: 'employment_terminated', actorUserId: ADMIN },
    };
    const scopes: (string | undefined)[] = [];
    const rows = new Map<string, Record<string, unknown>>([[`${T}|OUTBOX#o1`, item], [`${T}|USER#u9`, { userId: 'u9', cognitoUsername: 'u9@example.test', status: 'active' }]]);
    const ddb = {
      getTableName: () => 'edforge-identity-basic',
      getSystemClient: () => ({ send: jest.fn().mockResolvedValue({ Items: [item] }) }),
      getClient: jest.fn(async () => ({})),
      getItem: jest.fn(async (_c: unknown, t: string, k: string) => rows.get(`${t}|${k}`) ?? null),
      updateItem: jest.fn(async (_c: unknown, t: string, k: string, _e: string, v: Record<string, unknown>) => { rows.set(`${t}|${k}`, { ...rows.get(`${t}|${k}`), status: v[':s'] ?? 'pending' }); }),
    };
    const auth = { invalidateAllUserSessions: jest.fn(async () => { scopes.push(jobTenant()); return { revokedCount: 1 }; }) };
    const app = { get: (token: unknown) => (token === DynamoDBClientService ? ddb : token === UsersService ? {} : auth) };
    const handler = createIdentityJobsHandler({ getApp: async () => app as never, env: { JOB_CONTEXT_KEY: KEY } });
    await expect(handler({ outboxSweep: true })).resolves.toMatchObject({ delivered: 1 });
    expect(auth.invalidateAllUserSessions).toHaveBeenCalledWith(T, 'u9', 'u9@example.test', 'employment_terminated');
    expect(scopes).toEqual([T]);
    expect(rows.get(`${T}|OUTBOX#o1`)?.status).toBe('delivered');
  });

  it('{ outboxSweep: true } runs a login email change\'s follow-up and its straggler check, the latter in its tenant scope', async () => {
    const item = (id: string, kind: string, payload: Record<string, unknown>) => ({
      tenantId: T, entityKey: `OUTBOX#${id}`, entityType: 'OUTBOX', outboxId: id, kind, status: 'pending', attempts: 0,
      createdAt: '2026-12-10T00:00:00.000Z', nextAttemptAt: '2026-12-10T00:00:00.000Z', payload,
    });
    const items = [
      item('f1', LOGIN_REISSUE_FOLLOW_UP, { oldUsername: 'old@pending.edforge.invalid', oldSub: 'u-1', newUsername: 'real@school.edu.np', newSub: 'n-1' }),
      item('s1', LOGIN_REISSUE_STRAGGLERS, { oldUserId: 'u-1', newUserId: 'n-1' }),
    ];
    const rows = new Map<string, Record<string, unknown>>(items.map((i) => [`${T}|${i.entityKey}`, i]));
    const ddb = {
      getTableName: () => 'edforge-identity-basic',
      getSystemClient: () => ({ send: jest.fn().mockResolvedValue({ Items: items }) }),
      getItem: jest.fn(async (_c: unknown, t: string, k: string) => rows.get(`${t}|${k}`) ?? null),
      updateItem: jest.fn(async (_c: unknown, t: string, k: string, _e: string, v: Record<string, unknown>) => { rows.set(`${t}|${k}`, { ...rows.get(`${t}|${k}`), status: v[':s'] ?? 'pending' }); }),
    };
    const scopes: (string | undefined)[] = [];
    const reissue = {
      followUp: jest.fn(async () => { scopes.push(jobTenant()); }),
      moveStragglers: jest.fn(async () => { scopes.push(jobTenant()); }),
    };
    const app = { get: (token: unknown) => (token === DynamoDBClientService ? ddb : token === LoginReissueService ? reissue : {}) };
    const handler = createIdentityJobsHandler({ getApp: async () => app as never, env: { JOB_CONTEXT_KEY: KEY } });
    await expect(handler({ outboxSweep: true })).resolves.toMatchObject({ delivered: 2 });
    expect(reissue.followUp).toHaveBeenCalledWith(expect.objectContaining({ kind: LOGIN_REISSUE_FOLLOW_UP }));
    expect(reissue.moveStragglers).toHaveBeenCalledWith(expect.objectContaining({ kind: LOGIN_REISSUE_STRAGGLERS }));
    expect(scopes).toEqual([T, T]);
  });
});

describe('identity jobs: staff leave decision', () => {
  it('{ outboxSweep: true } publishes a due StaffLeaveDecided item', async () => {
    const publish = jest.spyOn(StaffLeaveDecidedPublisher.prototype, 'handle').mockResolvedValue(undefined);
    const item = {
      tenantId: T, entityKey: 'OUTBOX#l1', entityType: 'OUTBOX', outboxId: 'l1', kind: STAFF_LEAVE_DECIDED, status: 'pending', attempts: 0,
      createdAt: '2026-12-10T00:00:00.000Z', nextAttemptAt: '2026-12-10T00:00:00.000Z',
      payload: { schoolId: SCHOOL, staffId: 's1', leaveId: 'l1', decision: 'approved' },
    };
    const ddb = {
      getTableName: () => 'edforge-identity-basic',
      getSystemClient: () => ({ send: jest.fn().mockResolvedValue({ Items: [item] }) }),
      getItem: jest.fn(async () => item),
      updateItem: jest.fn(async () => undefined),
    };
    const app = { get: (token: unknown) => (token === DynamoDBClientService ? ddb : {}) };
    const handler = createIdentityJobsHandler({ getApp: async () => app as never, env: { JOB_CONTEXT_KEY: KEY } });
    await expect(handler({ outboxSweep: true })).resolves.toMatchObject({ delivered: 1 });
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ kind: STAFF_LEAVE_DECIDED }));
    publish.mockRestore();
  });
});

describe('identity jobs: repairStaffLifecycle (CORE-6.B10)', () => {
  const STAFF = 'dddddddd-0000-4000-8000-000000000001';
  const repairJob = (over: Record<string, unknown> = {}) => ({ version: 1, command: 'repairStaffLifecycle', tenantId: T, staffId: STAFF, dryRun: true, ...over });

  function buildRepair() {
    const scopes: (string | undefined)[] = [];
    const lifecycle = {
      repair: jest.fn(async (_s: string, _c: unknown, opts: { dryRun?: boolean }) => {
        scopes.push(jobTenant());
        return { outcome: opts.dryRun ? 'planned' : 'applied', plan: { effects: [{ kind: 'remove_staff_grant' }, { kind: 'disable_login' }] } };
      }),
    };
    const app = { get: (token: unknown) => (token === StaffLifecycleService ? lifecycle : undefined) };
    const handler = createIdentityJobsHandler({ getApp: async () => app as never, env: {} });
    return { handler, lifecycle, scopes };
  }

  it('runs the lifecycle repair as the system actor in the job\'s tenant scope, and returns only effect kinds', async () => {
    const { handler, lifecycle, scopes } = buildRepair();
    await expect(handler(repairJob())).resolves.toEqual({ ok: true, outcome: 'planned', effects: ['remove_staff_grant', 'disable_login'] });
    expect(lifecycle.repair).toHaveBeenCalledWith(STAFF, expect.objectContaining({ tenantId: T, userId: REPAIR_ACTOR, jwtToken: '' }), { dryRun: true });
    expect(scopes).toEqual([T]);
    await expect(handler(repairJob({ dryRun: false }))).resolves.toMatchObject({ ok: true, outcome: 'applied' });
  });

  it('a refusal comes back as a result; a server error throws', async () => {
    const { handler, lifecycle } = buildRepair();
    lifecycle.repair.mockRejectedValueOnce(new ConflictException({ code: 'STAFF_EMPLOYMENT_NOT_ENDED' }));
    await expect(handler(repairJob())).resolves.toEqual({ ok: false, code: 'STAFF_EMPLOYMENT_NOT_ENDED', status: 409, retryable: false });
    lifecycle.repair.mockRejectedValueOnce(new Error('Throttled'));
    await expect(handler(repairJob())).rejects.toThrow('Throttled');
  });

  it('a malformed repair request is not run', async () => {
    const { handler, lifecycle } = buildRepair();
    for (const bad of [repairJob({ staffId: '../x' }), repairJob({ tenantId: '' }), repairJob({ dryRun: 'yes' }), repairJob({ version: 2 })]) {
      expect(isRepairStaffLifecycleJob(bad)).toBe(false);
      await expect(handler(bad)).resolves.toMatchObject({ ok: false, code: 'MALFORMED_JOB' });
    }
    expect(lifecycle.repair).not.toHaveBeenCalled();
  });
});
