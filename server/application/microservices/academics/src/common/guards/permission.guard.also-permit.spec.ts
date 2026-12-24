import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionGuard } from './permission.guard';
import { ALSO_PERMIT_KEY } from '../decorators/also-permit.decorator';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';

jest.mock('@app/logger', () => ({
  AuditLoggerService: jest.fn().mockImplementation(() => ({ logPermissionDenied: jest.fn() })),
}));

const SCHOOL = 'school-1';

function ctx(): ExecutionContext {
  const request = {
    user: { userId: 'u1', tenantId: 't1', email: 'a@x.org', globalRole: 'StandardUser' },
    params: {}, query: { schoolId: SCHOOL }, body: {}, path: '/academics/transport/my-trips', method: 'GET',
    headers: { authorization: 'Bearer tok' },
  };
  return { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => jest.fn(), getClass: () => jest.fn() } as unknown as ExecutionContext;
}

describe('PermissionGuard — a second permission that also opens the route (#2403)', () => {
  const held = new Set<string>();
  const answer = async (_u: string, resource: string, action: string) => ({ allowed: held.has(`${resource}:${action}`) });
  const identity = { checkPermission: jest.fn(answer) };
  const reflector = new Reflector();
  let alt: unknown;

  beforeEach(() => {
    jest.clearAllMocks();
    identity.checkPermission.mockImplementation(answer);
    held.clear();
    alt = { resource: 'transport', action: 'view' };
    jest.spyOn(reflector, 'getAllAndOverride').mockImplementation((key: unknown) => {
      if (key === PERMISSION_KEY) return { resource: 'transport-crew', action: 'view' };
      if (key === ALSO_PERMIT_KEY) return alt;
      return undefined;
    });
  });

  const guard = () => new PermissionGuard(reflector, identity as never);

  it('opens for the main permission without asking about the second', async () => {
    held.add('transport-crew:view');
    await expect(guard().canActivate(ctx())).resolves.toBe(true);
    expect(identity.checkPermission).toHaveBeenCalledTimes(1);
  });

  it('opens for the second permission at the same school when the main one is refused', async () => {
    held.add('transport:view');
    await expect(guard().canActivate(ctx())).resolves.toBe(true);
    expect(identity.checkPermission).toHaveBeenLastCalledWith('u1', 'transport', 'view', SCHOOL, expect.objectContaining({ jwtToken: 'tok' }));
  });

  it('refuses a caller with neither, a route without a second permission, and a failed lookup', async () => {
    await expect(guard().canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
    held.add('transport:view');
    alt = undefined;
    await expect(guard().canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
    alt = { resource: 'transport', action: 'view' };
    identity.checkPermission.mockImplementation(async (_u: string, resource: string) => {
      if (resource === 'transport') throw new Error('down');
      return { allowed: false };
    });
    await expect(guard().canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('remembers both answers, so a cached refusal still lets the holder of the second through', async () => {
    held.add('transport:view');
    const g = guard();
    await expect(g.canActivate(ctx())).resolves.toBe(true);
    await expect(g.canActivate(ctx())).resolves.toBe(true);
    expect(identity.checkPermission).toHaveBeenCalledTimes(2);
  });
});
