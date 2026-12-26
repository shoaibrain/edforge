import { ExecutionContext, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionGuard } from './permission.guard';

jest.mock('@app/logger', () => ({
  AuditLoggerService: jest.fn().mockImplementation(() => ({ logPermissionDenied: jest.fn() })),
}));

describe('Finance PermissionGuard when identity cannot be asked', () => {
  it('answers try again, remembers nothing, and allows once the lookup recovers', async () => {
    const identity = {
      checkPermission: jest.fn()
        .mockResolvedValueOnce({ allowed: false, reason: 'Permission check unavailable' })
        .mockResolvedValueOnce({ allowed: true }),
      probeSchool: jest.fn().mockResolvedValue({ exists: true }),
    };
    const reflector = new Reflector();
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource: 'billing', action: 'view' });
    const guard = new PermissionGuard(reflector, identity as never);
    jest.spyOn(guard as never, 'assertSchoolExists' as never).mockResolvedValue(undefined as never);
    const request = { user: { tenantId: 't1', userId: 'u1', globalRole: 'TenantUser' }, params: { schoolId: 's1' }, query: {}, body: {}, method: 'GET', headers: {} };
    const context = { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => null, getClass: () => null } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).rejects.toThrow(ServiceUnavailableException);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(identity.checkPermission).toHaveBeenCalledTimes(2);
  });
});
