/**
 * CORE-8.B04 (LC-09; POL-10 recommended default A, unsigned) —
 * `POST /users/:id/invitations` resends an open invitation and re-issues a
 * lapsed one, through Cognito's `MessageAction: 'RESEND'` (a new generated
 * temporary password); active and disabled accounts are refused. With the
 * `inviteOnlyAccounts` flag on, no create path accepts an admin-chosen
 * temporary password. TenantAdmin only.
 */
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { LifecycleTable } from '../staff/staff-lifecycle-table.fixture';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

function build(user: Record<string, unknown> | null, cognito: Record<string, unknown> = { Enabled: true, UserStatus: 'FORCE_CHANGE_PASSWORD' }) {
  const table = new LifecycleTable();
  if (user) table.rows.set(`${T}|USER#u1`, { tenantId: T, entityKey: 'USER#u1', entityType: 'USER', userId: 'u1', cognitoUsername: 'u1@example.test', ...user });
  const send = jest.fn(async (cmd: { type?: string; params?: Record<string, unknown> }) => (cmd.type === 'AdminGetUserCommand' ? cognito : {}));
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const svc = new UsersService(table as never, noop as never, noop as never, noop as never, noop as never, noop as never, noop as never);
  Object.assign(svc, { cognitoClient: { send }, userPoolId: 'pool-1', peopleAudit: audit });
  return { svc, table, send, audit };
}
const resendCalls = (send: jest.Mock) => send.mock.calls.map(([c]) => c).filter((c) => c.type === 'AdminCreateUserCommand');

describe('POST /users/:id/invitations (CORE-8.B04)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

  it('an open invitation is resent: Cognito RESEND, an invitation row, lastInvitedAt, an audit row', async () => {
    const { svc, table, send, audit } = build({ status: 'pending', createdAt: daysAgo(2) });
    const res = await svc.sendInvitation('u1', ctx);
    expect(res).toMatchObject({ userId: 'u1', accountStatus: 'invited', invitation: { kind: 'resent', sentBy: 'admin-1' } });
    expect(resendCalls(send).map((c) => c.params)).toEqual([{ UserPoolId: 'pool-1', Username: 'u1@example.test', MessageAction: 'RESEND', DesiredDeliveryMediums: ['EMAIL'] }]);
    expect(resendCalls(send)[0].params).not.toHaveProperty('TemporaryPassword');
    expect(table.rows.get(`${T}|USER#u1`)?.lastInvitedAt).toBe(res.invitation.sentAt);
    expect([...table.rows.values()].filter((r) => r.entityType === 'USER_INVITATION')).toHaveLength(1);
    expect(audit.record).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'USER_INVITATION_SENT', after: expect.objectContaining({ kind: 'resent' }) }));
  });

  it('a lapsed invitation is re-issued', async () => {
    const { svc } = build({ status: 'pending', createdAt: daysAgo(10) });
    await expect(svc.sendInvitation('u1', ctx)).resolves.toMatchObject({ invitation: { kind: 'reissued' } });
  });

  it.each([
    ['signed in', { status: 'active', lastLoginAt: daysAgo(1) }, undefined, 'ACCOUNT_ALREADY_ACTIVE'],
    ['confirmed in Cognito', { status: 'pending', createdAt: daysAgo(2) }, { Enabled: true, UserStatus: 'CONFIRMED' }, 'ACCOUNT_ALREADY_ACTIVE'],
    ['disabled in the row', { status: 'inactive' }, undefined, 'ACCOUNT_DISABLED'],
    ['disabled in Cognito', { status: 'pending', createdAt: daysAgo(2) }, { Enabled: false }, 'ACCOUNT_DISABLED'],
  ])('an account %s is refused with 409, nothing sent', async (_n, user, cognito, code) => {
    const { svc, send, table } = build(user, cognito);
    const err = await svc.sendInvitation('u1', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code });
    expect(resendCalls(send)).toEqual([]);
    expect([...table.rows.values()].filter((r) => r.entityType === 'USER_INVITATION')).toHaveLength(0);
  });

  it('an unknown user is 404', async () => {
    await expect(build(null).svc.sendInvitation('u1', ctx)).rejects.toBeInstanceOf(NotFoundException);
  });

  describe('POL-10: inviteOnlyAccounts', () => {
    const create = (svc: UsersService, temporaryPassword?: string) =>
      svc.createUser({ email: 'n@example.test', firstName: 'Ne', lastName: 'Wu', ...(temporaryPassword && { temporaryPassword }) } as never, ctx);

    it('on: an admin-chosen temporary password is 400 before anything is written', async () => {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { inviteOnlyAccounts: 'on' } });
      const { svc, send } = build(null);
      const err = await create(svc, 'Chosen-pass-1').catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse()).toMatchObject({ code: 'TEMPORARY_PASSWORD_NOT_ALLOWED' });
      expect(send).not.toHaveBeenCalled();
    });

    it('off (default): accepted as before', async () => {
      const { svc } = build(null);
      const err = await create(svc, 'Chosen-pass-1').catch((e) => e);
      expect(err?.getResponse?.()?.code).not.toBe('TEMPORARY_PASSWORD_NOT_ALLOWED');
    });
  });

  it('role table: TenantAdmin only', async () => {
    const expected = Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : 403]));
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    expect(await roleTable(h, { controller: UsersController, handler: UsersController.prototype.sendInvitation, params: { id: 'u1' } }, async () => undefined)).toEqual(expected);
  });
});

describe('a person marked "no contact" is sent no invitation', () => {
  afterEach(() => jest.restoreAllMocks());

  const marked = { email: 'pat@example.test', contactRestricted: true };
  function withMarks(user: Record<string, unknown> | null, guardians: object[]) {
    const h = build(user);
    h.table.rows.set(`${T}|SCHOOL#s1`, { tenantId: T, entityKey: 'SCHOOL#s1', entityType: 'SCHOOL', schoolId: 's1' });
    Object.assign((h.svc as unknown as { contactMarks: object }).contactMarks, {
      ddb: { send: jest.fn().mockResolvedValue({ Items: [{ studentId: 'st1', guardians }] }) },
    });
    Object.assign(h.table, { queryGSI: jest.fn().mockResolvedValue({ items: [] }) });
    return h;
  }
  const parent = { status: 'pending', email: 'pat@example.test', cognitoUsername: 'pat@example.test', firstName: 'Pat', lastName: 'Rai', createdAt: daysAgo(2) };

  it.each([
    ['their login', [{ userId: 'u1', contactRestricted: true }]],
    ['their email', [marked]],
    ['their number and name', [{ phone: '9800000001', firstName: 'Pat', lastName: 'Rai', contactRestricted: true }]],
  ])('a resend is refused when the mark is on %s', async (_n, guardians) => {
    const { svc, send, table } = withMarks({ ...parent, phone: '9800000001' }, guardians);
    const err = await svc.sendInvitation('u1', ctx).catch((e) => e);
    expect(err.getResponse?.()).toMatchObject({ code: 'CONTACT_RESTRICTED' });
    expect(resendCalls(send)).toEqual([]);
    expect([...table.rows.values()].filter((r) => r.entityType === 'USER_INVITATION')).toHaveLength(0);
  });

  it('a number alone is not a person: someone else on a marked number is still invited', async () => {
    const { svc, send } = withMarks({ ...parent, email: 'kim@example.test', cognitoUsername: 'kim@example.test', firstName: 'Kim', phone: '9800000001' }, [
      { phone: '9800000001', firstName: 'Pat', lastName: 'Rai', contactRestricted: true },
    ]);
    await svc.sendInvitation('u1', ctx);
    expect(resendCalls(send)).toHaveLength(1);
  });

  it('a new login for a marked email is refused before Cognito is called', async () => {
    const { svc, send } = withMarks(null, [marked]);
    const err = await svc.createUser({ email: ' Pat@example.test ', firstName: 'Ne', lastName: 'Wu' } as never, ctx).catch((e) => e);
    expect(err.getResponse?.()).toMatchObject({ code: 'CONTACT_RESTRICTED' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('placeholder emails (EMAIL_NOT_DELIVERABLE)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('an invitation to a placeholder login is 409 pointing at the login email change, and nothing is sent', async () => {
    const { svc, send, table } = build({ status: 'pending', createdAt: daysAgo(2), cognitoUsername: 'x@pending.edforge.invalid', email: 'x@pending.edforge.invalid' });
    const err = await svc.sendInvitation('u1', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_NOT_DELIVERABLE', use: 'PATCH /staff/:staffId/account' });
    expect(resendCalls(send)).toEqual([]);
    expect([...table.rows.values()].filter((r) => r.entityType === 'USER_INVITATION')).toHaveLength(0);
  });

  it('a new login for a placeholder email is 400 before Cognito is called', async () => {
    const { svc, send } = build(null);
    const err = await svc.createUser({ email: ' New@Pending.EdForge.Invalid ', firstName: 'Ne', lastName: 'Wu' } as never, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_NOT_DELIVERABLE' });
    expect(send).not.toHaveBeenCalled();
  });
});
