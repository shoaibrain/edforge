import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionGuard } from './permission.guard';
import { PORTAL_TIMETABLE_READ_KEY } from '../decorators/portal-timetable-read.decorator';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';

jest.mock('@app/logger', () => ({
  AuditLoggerService: jest.fn().mockImplementation(() => ({ logPermissionDenied: jest.fn() })),
}));

const SCHOOL = 'school-1';

function ctx(query: Record<string, string>, method = 'GET'): ExecutionContext {
  const request = {
    user: { userId: 'u1', tenantId: 't1', email: 'p@x.org', globalRole: 'StandardUser' },
    params: {},
    query: { schoolId: SCHOOL, ...query },
    body: {},
    path: '/academics/sections',
    method,
    headers: { authorization: 'Bearer tok' },
  };
  return { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => jest.fn(), getClass: () => jest.fn() } as unknown as ExecutionContext;
}

describe('PermissionGuard — portal timetable read (#1651)', () => {
  const identity = { checkPermission: jest.fn().mockResolvedValue({ allowed: false, reason: 'no role grant' }) };
  const dataScope = { resolveScope: jest.fn() };
  const reflector = new Reflector();
  let marked = true;
  let guard: PermissionGuard;

  beforeEach(() => {
    jest.clearAllMocks();
    marked = true;
    jest.spyOn(reflector, 'getAllAndOverride').mockImplementation((key: unknown) => {
      if (key === PERMISSION_KEY) return { resource: 'scheduling', action: 'view' };
      if (key === PORTAL_TIMETABLE_READ_KEY) return marked;
      return undefined;
    });
    guard = new PermissionGuard(reflector, identity as never, undefined, dataScope as never);
  });

  const ranged = { view: 'timetable', from: '2026-12-14', to: '2026-12-20' };

  it('allows a Parent or Student (student scope) to read the ranged timetable', async () => {
    dataScope.resolveScope.mockResolvedValue({ type: 'student', schoolId: SCHOOL, studentIds: ['s1'], role: 'Parent' });
    await expect(guard.canActivate(ctx(ranged))).resolves.toBe(true);
  });

  it('refuses a caller whose scope is not a portal scope', async () => {
    dataScope.resolveScope.mockResolvedValue({ type: 'section', schoolId: SCHOOL });
    await expect(guard.canActivate(ctx(ranged))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses other views and the plain section list', async () => {
    dataScope.resolveScope.mockResolvedValue({ type: 'student', schoolId: SCHOOL, studentIds: ['s1'], role: 'Student' });
    await expect(guard.canActivate(ctx({ view: 'attention' }))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(ctx({}))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(ctx({ view: 'timetable', date: '2026-12-14' }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses a write method and an unmarked handler', async () => {
    dataScope.resolveScope.mockResolvedValue({ type: 'student', schoolId: SCHOOL, studentIds: ['s1'], role: 'Student' });
    await expect(guard.canActivate(ctx(ranged, 'POST'))).rejects.toBeInstanceOf(ForbiddenException);
    marked = false;
    await expect(guard.canActivate(ctx(ranged))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses when scope resolution fails', async () => {
    dataScope.resolveScope.mockRejectedValue(new Error('down'));
    await expect(guard.canActivate(ctx(ranged))).rejects.toBeInstanceOf(ForbiddenException);
  });
});
