import { ExecutionContext, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { ALSO_PERMIT_KEY } from '../decorators/also-permit.decorator';
import { PermissionGuard } from './permission.guard';

jest.mock('@app/logger', () => ({
  AuditLoggerService: jest.fn().mockImplementation(() => ({ logPermissionDenied: () => undefined })),
}));

const unavailable = { allowed: false, reason: 'Permission check unavailable — access denied (fail-closed)' };

describe('PermissionGuard when identity cannot be asked', () => {
  const identity = { checkPermission: jest.fn(), checkPermissionAnySchool: jest.fn() };
  const reflector = new Reflector();
  let alternative: { resource: string; action: string } | undefined;
  let anySchool: boolean;

  const context = (query: Record<string, string> = { schoolId: 's1' }) => {
    const request = { user: { tenantId: 't1', userId: 'u1', globalRole: 'TenantUser' }, params: {}, query, method: 'GET', headers: {} };
    return { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => null, getClass: () => null } as unknown as ExecutionContext;
  };

  beforeEach(() => {
    identity.checkPermission.mockReset();
    identity.checkPermissionAnySchool.mockReset();
    alternative = undefined;
    anySchool = false;
    jest.spyOn(reflector, 'getAllAndOverride').mockImplementation((key: unknown) => {
      if (key === PERMISSION_KEY) return { resource: 'exams', action: 'view', allowAnySchool: anySchool };
      if (key === ALSO_PERMIT_KEY) return alternative;
      return undefined;
    });
  });

  it('answers try again, lets nobody in, remembers nothing, and allows once the lookup recovers', async () => {
    identity.checkPermission.mockResolvedValueOnce(unavailable).mockResolvedValueOnce({ allowed: true });
    const guard = new PermissionGuard(reflector, identity as never);
    await expect(guard.canActivate(context())).rejects.toMatchObject({ status: 503, response: { code: 'IDENTITY_UNAVAILABLE' } });
    await expect(guard.canActivate(context())).resolves.toBe(true);
    expect(identity.checkPermission).toHaveBeenCalledTimes(2);
  });

  it('keeps a real no as a remembered no', async () => {
    identity.checkPermission.mockResolvedValue({ allowed: false, reason: 'No active role at this school' });
    const guard = new PermissionGuard(reflector, identity as never);
    await expect(guard.canActivate(context())).rejects.toThrow(ForbiddenException);
    await expect(guard.canActivate(context())).rejects.toThrow(ForbiddenException);
    expect(identity.checkPermission).toHaveBeenCalledTimes(1);
  });

  it('answers try again when only the alternative permission could not be looked up', async () => {
    alternative = { resource: 'students', action: 'view' };
    identity.checkPermission
      .mockResolvedValueOnce({ allowed: false })
      .mockResolvedValueOnce(unavailable)
      .mockResolvedValueOnce({ allowed: true });
    const guard = new PermissionGuard(reflector, identity as never);
    await expect(guard.canActivate(context())).rejects.toThrow(ServiceUnavailableException);
    await expect(guard.canActivate(context())).resolves.toBe(true);
    expect(identity.checkPermission).toHaveBeenCalledTimes(3);
  });

  it('does the same for a read allowed at any school', async () => {
    anySchool = true;
    identity.checkPermissionAnySchool.mockResolvedValueOnce(unavailable).mockResolvedValueOnce({ allowed: true });
    const guard = new PermissionGuard(reflector, identity as never);
    await expect(guard.canActivate(context({}))).rejects.toThrow(ServiceUnavailableException);
    await expect(guard.canActivate(context({}))).resolves.toBe(true);
  });
});
