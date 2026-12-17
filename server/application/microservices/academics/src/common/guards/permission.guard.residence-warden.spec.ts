import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionGuard } from './permission.guard';
import { RESIDENCE_WARDEN_ACCESS_KEY } from '../decorators/residence-warden-access.decorator';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';

jest.mock('@app/logger', () => ({
  AuditLoggerService: jest.fn().mockImplementation(() => ({ logPermissionDenied: jest.fn() })),
}));

const SCHOOL = 'school-1';

function ctx(): ExecutionContext {
  const request = {
    user: { userId: 'u1', tenantId: 't1', email: 'w@x.org', globalRole: 'StandardUser' },
    params: { schoolId: SCHOOL }, query: {}, body: {}, path: '/academics/schools/school-1/residential-leaves/l1/out', method: 'POST',
    headers: { authorization: 'Bearer tok' },
  };
  return { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => jest.fn(), getClass: () => jest.fn() } as unknown as ExecutionContext;
}

describe('PermissionGuard — residence warden access (#1947)', () => {
  const identity = { checkPermission: jest.fn().mockResolvedValue({ allowed: false, reason: 'no role grant' }) };
  const wardens = { grants: jest.fn() };
  const reflector = new Reflector();
  let marked = true;

  beforeEach(() => {
    jest.clearAllMocks();
    marked = true;
    jest.spyOn(reflector, 'getAllAndOverride').mockImplementation((key: unknown) => {
      if (key === PERMISSION_KEY) return { resource: 'students', action: 'edit' };
      if (key === RESIDENCE_WARDEN_ACCESS_KEY) return marked;
      return undefined;
    });
  });

  const guard = (w: unknown = wardens) => new PermissionGuard(reflector, identity as never, undefined, undefined, w as never);

  it('lets a refused warden through on a marked route, asking about the named school', async () => {
    wardens.grants.mockResolvedValue(true);
    await expect(guard().canActivate(ctx())).resolves.toBe(true);
    expect(wardens.grants).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't1', userId: 'u1', jwtToken: 'tok' }), SCHOOL);
  });

  it('refuses someone who keeps no residence, an unmarked route, a module without wardens, and a failed lookup', async () => {
    wardens.grants.mockResolvedValue(false);
    await expect(guard().canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
    wardens.grants.mockResolvedValue(true);
    marked = false;
    await expect(guard().canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
    marked = true;
    await expect(guard(null).canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
    wardens.grants.mockRejectedValue(new Error('down'));
    await expect(guard().canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a cached refusal still meets the archived-school check before any grant', async () => {
    const g = guard();
    wardens.grants.mockResolvedValue(false);
    await expect(g.canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
    // The refusal is now cached; the school is archived meanwhile, as another write learned.
    (g as any).rememberSchoolArchived('t1', SCHOOL, true);
    wardens.grants.mockClear().mockResolvedValue(true);
    await expect(g.canActivate(ctx())).rejects.toMatchObject({ response: { code: 'SCHOOL_ARCHIVED' } });
    expect(wardens.grants).not.toHaveBeenCalled();
    expect(identity.checkPermission).toHaveBeenCalledTimes(1);
  });
});
