/**
 * CORE-8.B06 (DATA-04) — `POST /users`:
 * - the Cognito user is created with `SUPPRESS`; the invitation (`RESEND`)
 *   goes out only after the USER, invitation and preference rows exist;
 * - a Cognito user this tenant already has without a USER row (an earlier
 *   attempt failed) is adopted; one in another tenant is 409 EMAIL_IN_USE;
 * - a row write that fails removes the Cognito user this request created;
 * - with `Idempotency-Key`, a retry gets the first response, a different
 *   body is 409, a malformed key is 400.
 */
import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { IdempotencyConflictError } from '../common/services/idempotency.service';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
const dto = { email: 'New@example.test', firstName: 'Ne', lastName: 'Wu' } as never;

function build(opts: { existsIn?: string; failPut?: string; failInvite?: boolean } = {}) {
  const order: string[] = [];
  const puts: Array<Record<string, unknown>> = [];
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn().mockResolvedValue({ items: [] }),
    query: jest.fn().mockResolvedValue({ items: [] }),
    getItem: jest.fn().mockResolvedValue({ tier: 'basic', name: 'Test School Group' }),
    putItem: jest.fn(async (_c: unknown, item: Record<string, unknown>) => {
      if (item.entityType === opts.failPut) throw new Error('throttled');
      order.push(`put:${item.entityType}`);
      puts.push(item);
    }),
  };
  const send = jest.fn(async (cmd: { type: string; params: Record<string, unknown> }) => {
    const action = cmd.params.MessageAction ? `${cmd.type}:${cmd.params.MessageAction}` : cmd.type;
    order.push(action);
    if (action === 'AdminCreateUserCommand:SUPPRESS' && opts.existsIn) throw Object.assign(new Error('exists'), { name: 'UsernameExistsException' });
    if (action === 'AdminCreateUserCommand:SUPPRESS') return { User: { Attributes: [{ Name: 'sub', Value: 'new-sub' }] } };
    if (cmd.type === 'AdminGetUserCommand') return { UserAttributes: [{ Name: 'sub', Value: 'old-sub' }, { Name: 'custom:tenantId', Value: opts.existsIn }] };
    if (action === 'AdminCreateUserCommand:RESEND' && opts.failInvite) throw new Error('SES throttled');
    return {};
  });
  const svc = new UsersService(ddb as never, noop as never, noop as never, noop as never, noop as never, noop as never, noop as never);
  Object.assign(svc, { cognitoClient: { send }, userPoolId: 'pool-1', peopleAudit: { record: jest.fn() } });
  return { svc, order, puts, send };
}

describe('POST /users: invite after the rows, adopt, compensate (CORE-8.B06)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('creates the Cognito user suppressed, writes the rows, then sends the invitation', async () => {
    const { svc, order, send } = build();
    await expect(svc.createUser(dto, ctx)).resolves.toMatchObject({ userId: 'new-sub', email: 'new@example.test' });
    const createAt = order.indexOf('AdminCreateUserCommand:SUPPRESS');
    const inviteAt = order.indexOf('AdminCreateUserCommand:RESEND');
    expect(createAt).toBeGreaterThanOrEqual(0);
    expect(order.slice(createAt, inviteAt).filter((o) => o.startsWith('put:'))).toEqual(['put:USER', 'put:USER_INVITATION', 'put:USER_PREFERENCES']);
    const invite = send.mock.calls.map(([c]) => c).find((c) => c.params.MessageAction === 'RESEND')!;
    expect(invite.params).toMatchObject({ UserPoolId: 'pool-1', Username: 'new@example.test', DesiredDeliveryMediums: ['EMAIL'] });
  });

  it('the new login carries the tenant name, as the provisioned admin\'s does', async () => {
    const { svc, send } = build();
    await svc.createUser(dto, ctx);
    const create = send.mock.calls.map(([c]) => c).find((c) => c.params.MessageAction === 'SUPPRESS')!;
    expect(create.params.UserAttributes).toContainEqual({ Name: 'custom:tenantName', Value: 'Test School Group' });
  });

  it('adopts a Cognito user this tenant already has without a USER row; no second Cognito user', async () => {
    const { svc, puts, order } = build({ existsIn: T });
    await expect(svc.createUser(dto, ctx)).resolves.toMatchObject({ userId: 'old-sub' });
    expect(puts.find((p) => p.entityType === 'USER')).toMatchObject({ userId: 'old-sub' });
    expect(order).toContain('AdminCreateUserCommand:RESEND');
  });

  it('a Cognito user of another tenant is 409 EMAIL_IN_USE without a tenant hint; nothing is written', async () => {
    const { svc, puts } = build({ existsIn: 'tenant-other' });
    const err = await svc.createUser(dto, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toEqual({ code: 'EMAIL_IN_USE', message: 'This email address is already in use' });
    expect(puts).toEqual([]);
  });

  it('a row that cannot be written removes the Cognito user this request created, and no invitation goes out', async () => {
    const { svc, order } = build({ failPut: 'USER_INVITATION' });
    await expect(svc.createUser(dto, ctx)).rejects.toThrow();
    expect(order).toContain('AdminDeleteUserCommand');
    expect(order).not.toContain('AdminCreateUserCommand:RESEND');
  });

  it('an adopted Cognito user is not removed when a row fails', async () => {
    const { svc, order } = build({ existsIn: T, failPut: 'USER' });
    await expect(svc.createUser(dto, ctx)).rejects.toThrow();
    expect(order).not.toContain('AdminDeleteUserCommand');
  });

  it('an invitation that cannot be sent leaves the account for a resend; the request succeeds', async () => {
    const { svc } = build({ failInvite: true });
    await expect(svc.createUser(dto, ctx)).resolves.toMatchObject({ userId: 'new-sub', accountStatus: 'invited' });
  });
});

describe('POST /users with Idempotency-Key (CORE-8.B06)', () => {
  const tenant = { tenantId: T, userId: 'admin-1', globalRole: 'TenantAdmin' } as never;
  const req = { headers: {} } as never;
  function controller(runOnce: jest.Mock, createUser = jest.fn().mockResolvedValue({ userId: 'u1' })) {
    const idempotency = {
      validateKey: (k: string) => { if (k.length < 16) throw new Error('Invalid Idempotency-Key'); return k; },
      runOnce,
    };
    return { c: new UsersController({ createUser, assertNotUnjoinedStaffEmail: jest.fn() } as never, {} as never, {} as never, idempotency as never), createUser };
  }

  it('without a key the user is created directly', async () => {
    const runOnce = jest.fn();
    const { c, createUser } = controller(runOnce);
    await expect(c.createUser(dto, tenant, req)).resolves.toEqual({ userId: 'u1' });
    expect(runOnce).not.toHaveBeenCalled();
    expect(createUser).toHaveBeenCalledTimes(1);
  });

  it('with a key, the create runs once under it; a replay returns the cached response', async () => {
    const runOnce = jest.fn(async (_ctx: unknown, p: { executor: () => Promise<unknown>; requestSignature: string }) => ({ fromCache: false, value: await p.executor() }));
    const { c, createUser } = controller(runOnce);
    await c.createUser(dto, tenant, req, 'key-0123456789abcdef');
    expect(runOnce.mock.calls[0][1]).toMatchObject({ idempotencyKey: 'key-0123456789abcdef', requestSignature: 'POST /users', requestBody: dto });
    runOnce.mockResolvedValueOnce({ fromCache: true, value: { userId: 'u1' } });
    await expect(c.createUser(dto, tenant, req, 'key-0123456789abcdef')).resolves.toEqual({ userId: 'u1' });
    expect(createUser).toHaveBeenCalledTimes(1);
  });

  it('the same key with another body is 409; a malformed key is 400', async () => {
    const { c } = controller(jest.fn().mockRejectedValue(new IdempotencyConflictError('key-0123456789abcdef')));
    const conflict = await c.createUser(dto, tenant, req, 'key-0123456789abcdef').catch((e) => e);
    expect(conflict).toBeInstanceOf(ConflictException);
    expect(conflict.getResponse()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSE_WITH_DIFFERENT_BODY' });
    const bad = await c.createUser(dto, tenant, req, 'short').catch((e) => e);
    expect(bad).toBeInstanceOf(BadRequestException);
    expect(bad.getResponse()).toMatchObject({ code: 'INVALID_IDEMPOTENCY_KEY' });
  });
});

describe('the staff record made with a new login', () => {
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it('is hired on the school\'s day, not the UTC one', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-15T19:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    const { svc } = build();
    const createStaff = jest.fn().mockResolvedValue({ staffId: 'st-1' });
    const getItem = jest.fn(async (_c: unknown, _t: string, key: string) =>
      key === 'SETTINGS#WORKSPACE' ? { regional: { defaultTimezone: 'Asia/Kathmandu' } } : { tier: 'basic', name: 'Test School Group' });
    Object.assign(svc, { staffService: { createStaff } });
    Object.assign((svc as any).dynamoDBClient, { getItem });
    await svc.createUser({ ...(dto as object), schoolId: 'school-1', staffRole: 'Teacher' } as never, ctx);
    expect(createStaff.mock.calls[0][0].hireDate).toBe('2026-12-16');
  });
});
