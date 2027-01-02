/**
 * CORE-8.B10 (LC-11) — `PATCH /users/:id/global-role` takes
 * `{ globalRole: 'TenantAdmin' | 'TenantUser' }` and revokes the user's
 * sessions so the new role takes effect. The UI sent `{ newRole }` with
 * `StandardUser`, which the contract refuses; the FE wave aligns it.
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { changeGlobalRoleResponseSchema, changeGlobalRoleSchema } from '@aibrains/shared-types';
import { ChangeGlobalRoleDtoZ } from '../common/dto/zod-dtos';
import { UsersService } from './users.service';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });

describe('global role change contract (CORE-8.B10)', () => {
  it('accepts { globalRole } with TenantAdmin or TenantUser', () => {
    expect(changeGlobalRoleSchema.parse({ globalRole: 'TenantUser' })).toEqual({ globalRole: 'TenantUser' });
    expect(changeGlobalRoleSchema.parse({ globalRole: 'TenantAdmin' })).toEqual({ globalRole: 'TenantAdmin' });
  });

  it('refuses the payload the UI sent ({ newRole: StandardUser })', () => {
    expect(changeGlobalRoleSchema.safeParse({ newRole: 'StandardUser' }).success).toBe(false);
    expect(changeGlobalRoleSchema.safeParse({ globalRole: 'StandardUser' }).success).toBe(false);
  });

  it('the route body class is the shared schema', () => {
    expect((ChangeGlobalRoleDtoZ as unknown as { schema: unknown }).schema).toBe(changeGlobalRoleSchema);
  });
});

describe('global role change revokes sessions (CORE-8.B10)', () => {
  function build(target: Record<string, unknown>) {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(target),
      query: jest.fn().mockResolvedValue({ items: [{ userId: 'other-admin', globalRole: 'TenantAdmin', status: 'active', lastLoginAt: '2026-11-01T00:00:00.000Z' }] }),
      updateItem: jest.fn().mockResolvedValue({}),
    };
    const auth = { invalidateAllUserSessions: jest.fn().mockResolvedValue({ revokedCount: 3 }) };
    const svc = new UsersService(ddb as never, noop as never, auth as never, noop as never, noop as never, noop as never, noop as never);
    const send = jest.fn().mockResolvedValue({});
    Object.assign(svc, { cognitoClient: { send }, peopleAudit: { record: jest.fn() } });
    return { svc, auth, send, ddb };
  }
  const target = { userId: 'u1', cognitoUsername: 'u1@example.test', email: 'u1@example.test', globalRole: 'TenantUser', status: 'active' };

  it('promoting updates Cognito and the row, then revokes every session; the response says how many', async () => {
    const { svc, auth, send, ddb } = build(target);
    const res = await svc.changeGlobalRole('u1', 'TenantAdmin', ctx);
    expect(changeGlobalRoleResponseSchema.parse(res)).toEqual({ userId: 'u1', previousRole: 'TenantUser', newRole: 'TenantAdmin', sessionsRevoked: 3 });
    expect(send.mock.calls.at(-1)![0].params).toMatchObject({ Username: 'u1@example.test', UserAttributes: [{ Name: 'custom:userRole', Value: 'TenantAdmin' }] });
    expect(ddb.updateItem.mock.calls[0][4]).toMatchObject({ ':newRole': 'TenantAdmin' });
    expect(auth.invalidateAllUserSessions).toHaveBeenCalledWith(T, 'u1', 'u1@example.test', expect.stringContaining('TenantUser to TenantAdmin'));
  });

  it('the same role is 409; an inactive user is 400; your own role is 409', async () => {
    await expect(build(target).svc.changeGlobalRole('u1', 'TenantUser', ctx)).rejects.toBeInstanceOf(ConflictException);
    await expect(build({ ...target, status: 'inactive' }).svc.changeGlobalRole('u1', 'TenantAdmin', ctx)).rejects.toBeInstanceOf(BadRequestException);
    await expect(build(target).svc.changeGlobalRole('admin-1', 'TenantUser', ctx)).rejects.toBeInstanceOf(ConflictException);
  });

  it.each(['inactive', 'suspended', 'locked'])('lowers an admin whose login is %s, records it, and never enables it', async (status) => {
    const { svc, send, ddb } = build({ ...target, globalRole: 'TenantAdmin', status });
    await expect(svc.changeGlobalRole('u1', 'TenantUser', ctx)).resolves.toMatchObject({ previousRole: 'TenantAdmin', newRole: 'TenantUser' });
    // one Cognito write, the role attribute: no enable, no read needed
    expect(send.mock.calls).toHaveLength(1);
    expect(send.mock.calls[0][0].params).toMatchObject({ UserAttributes: [{ Name: 'custom:userRole', Value: 'TenantUser' }] });
    expect(ddb.updateItem.mock.calls[0][3]).not.toContain('status');
    expect((svc as unknown as { peopleAudit: { record: jest.Mock } }).peopleAudit.record)
      .toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'USER_GLOBAL_ROLE_CHANGED' }));
  });

  it.each(['inactive', 'suspended', 'locked'])('never raises the role of a login that is %s', async (status) => {
    const { svc, send, ddb } = build({ ...target, status });
    await expect(svc.changeGlobalRole('u1', 'TenantAdmin', ctx)).rejects.toBeInstanceOf(BadRequestException);
    expect(send.mock.calls.filter((c) => c[0].params.UserAttributes)).toEqual([]);
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('never raises a login whose sign-in is off though its record reads active', async () => {
    const { svc, send, ddb } = build(target);
    send.mockResolvedValue({ Enabled: false });
    await expect(svc.changeGlobalRole('u1', 'TenantAdmin', ctx)).rejects.toBeInstanceOf(BadRequestException);
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });
});
