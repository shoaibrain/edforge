import { ConflictException, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of } from 'rxjs';
import { ALLOW_ARCHIVED_SCHOOL_KEY, SCHOOL_ARCHIVED, SchoolArchivedInterceptor } from './school-archived';
import { RolesService } from '../../roles/roles.service';
import { PermissionGuard } from './permission.guard';

const T = 'tenant-1';
const SID = 'school-1';

function httpContext(request: Record<string, unknown>, allow = false): { ctx: ExecutionContext; reflector: Reflector } {
  const handler = () => undefined;
  const reflector = new Reflector();
  jest.spyOn(reflector, 'getAllAndOverride').mockImplementation((key) => (key === ALLOW_ARCHIVED_SCHOOL_KEY ? allow : undefined));
  const ctx = {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => handler,
    getClass: () => Object,
  } as unknown as ExecutionContext;
  return { ctx, reflector };
}

function db(status: string | undefined) {
  return {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(status ? { status } : null),
  };
}

const next = { handle: jest.fn(() => of('handled')) };

describe('SchoolArchivedInterceptor (R4B-8)', () => {
  beforeEach(() => next.handle.mockClear());

  const write = (where: 'params' | 'query' | 'body') => ({
    method: 'PATCH',
    user: { tenantId: T },
    headers: { authorization: 'Bearer jwt' },
    params: where === 'params' ? { schoolId: SID } : {},
    query: where === 'query' ? { schoolId: SID } : {},
    body: where === 'body' ? { schoolId: SID } : {},
  });

  it.each(['params', 'query', 'body'] as const)('refuses a write naming an archived school in the %s with 409 SCHOOL_ARCHIVED', async (where) => {
    const ddb = db('archived');
    const { ctx, reflector } = httpContext(write(where));
    const err: any = await lastValueFrom(new SchoolArchivedInterceptor(reflector, ddb as any).intercept(ctx, next)).catch((e: ConflictException) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: SCHOOL_ARCHIVED });
    expect(ddb.getClient).toHaveBeenCalledWith(T, 'jwt');
    expect(ddb.getItem).toHaveBeenCalledWith({}, T, `SCHOOL#${SID}`);
    expect(next.handle).not.toHaveBeenCalled();
  });

  it('refuses TenantAdmin too: the interceptor does not look at the role', async () => {
    const { ctx, reflector } = httpContext({ ...write('params'), user: { tenantId: T, globalRole: 'TenantAdmin' } });
    await expect(lastValueFrom(new SchoolArchivedInterceptor(reflector, db('archived') as any).intercept(ctx, next))).rejects.toThrow(ConflictException);
  });

  it('lets a write to a live school through', async () => {
    const { ctx, reflector } = httpContext(write('params'));
    await expect(lastValueFrom(new SchoolArchivedInterceptor(reflector, db('active') as any).intercept(ctx, next))).resolves.toBe('handled');
  });

  it('lets reads, @AllowArchivedSchool routes and writes naming no school through without a lookup', async () => {
    for (const [request, allow] of [
      [{ ...write('params'), method: 'GET' }, false],
      [write('params'), true],
      [{ ...write('params'), params: {} }, false],
    ] as const) {
      const ddb = db('archived');
      const { ctx, reflector } = httpContext(request, allow);
      await expect(lastValueFrom(new SchoolArchivedInterceptor(reflector, ddb as any).intercept(ctx, next))).resolves.toBe('handled');
      expect(ddb.getItem).not.toHaveBeenCalled();
    }
  });

  it('lets the write through when the lookup fails', async () => {
    const ddb = { getClient: jest.fn().mockRejectedValue(new Error('sts down')), getItem: jest.fn() };
    const { ctx, reflector } = httpContext(write('params'));
    await expect(lastValueFrom(new SchoolArchivedInterceptor(reflector, ddb as any).intercept(ctx, next))).resolves.toBe('handled');
  });
});

describe('RolesService.checkPermission at an archived school (R4B-8)', () => {
  const check = (globalRole: string, action: string, status: string | undefined) =>
    RolesService.prototype.checkPermission.call(
      { dynamoDBClient: db(status) },
      { resource: 'grades', action: action as never, schoolId: SID },
      { tenantId: T, userId: 'u1', email: '', globalRole: globalRole as never, jwtToken: 'jwt' },
    );

  it('answers SCHOOL_ARCHIVED for a write, TenantAdmin included', async () => {
    await expect(check('TenantAdmin', 'edit', 'archived')).resolves.toEqual({ allowed: false, reason: SCHOOL_ARCHIVED });
    await expect(check('TenantUser', 'create', 'archived')).resolves.toEqual({ allowed: false, reason: SCHOOL_ARCHIVED });
  });

  it('still allows reads at an archived school and TenantAdmin writes at a live one', async () => {
    await expect(check('TenantAdmin', 'view', 'archived')).resolves.toEqual({ allowed: true });
    await expect(check('TenantAdmin', 'export', 'archived')).resolves.toEqual({ allowed: true });
    await expect(check('TenantAdmin', 'edit', 'active')).resolves.toEqual({ allowed: true });
  });
});

describe('identity PermissionGuard maps SCHOOL_ARCHIVED to 409 (R4B-8)', () => {
  it('throws 409 SCHOOL_ARCHIVED, not 403', async () => {
    const reflector = new Reflector();
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource: 'branding', action: 'configure' });
    const roles = { checkPermission: jest.fn().mockResolvedValue({ allowed: false, reason: SCHOOL_ARCHIVED }) };
    const guard = new PermissionGuard(reflector, roles as any, {} as any);
    const ctx = {
      switchToHttp: () => ({ getRequest: () => ({ user: { tenantId: T, userId: 'u1', globalRole: 'TenantUser' }, params: { schoolId: SID }, headers: {} }) }),
      getHandler: () => undefined,
      getClass: () => Object,
    } as unknown as ExecutionContext;
    const err: any = await guard.canActivate(ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: SCHOOL_ARCHIVED });
  });
});
