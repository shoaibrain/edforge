import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionGuard } from './permission.guard';
import { ABSENCE_QUEUE_ACCESS_KEY } from '../decorators/absence-queue-access.decorator';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';

jest.mock('@app/logger', () => ({
  AuditLoggerService: jest.fn().mockImplementation(() => ({ logPermissionDenied: jest.fn() })),
}));

const SCHOOL = 'school-1';
const flags = (mode?: string) => {
  if (mode) process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAbsenceQueueRoles: mode } });
  else delete process.env.CORE_FLAGS_JSON;
};

function ctx(): ExecutionContext {
  const request = {
    user: { userId: 'u1', tenantId: 't1', email: 'p@x.org', globalRole: 'StandardUser' },
    params: {},
    query: { schoolId: SCHOOL },
    body: {},
    path: '/messages/whatsapp/queue',
    method: 'GET',
    headers: { authorization: 'Bearer tok' },
  };
  return { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => jest.fn(), getClass: () => jest.fn() } as unknown as ExecutionContext;
}

describe('PermissionGuard — absence queue roles (#2373)', () => {
  const staffAs = (role: string) => ({ staffId: 'st-1', role, employmentStatus: 'active', primarySchoolId: SCHOOL, schoolAssignments: [{ schoolId: SCHOOL, isPrimary: true, role }] });
  const identity = {
    checkPermission: jest.fn().mockResolvedValue({ allowed: false, reason: 'no role grant' }),
    getOwnStaffId: jest.fn(),
    getStaffIfExists: jest.fn(),
  };
  const dataScope = { resolveScope: jest.fn() };
  const reflector = new Reflector();
  let roles: string[] | undefined;
  let guard: PermissionGuard;

  beforeEach(() => {
    jest.clearAllMocks();
    identity.getOwnStaffId.mockResolvedValue({ staffId: 'st-1', failed: false });
    identity.getStaffIfExists.mockResolvedValue(staffAs('admin_staff'));
    roles = ['Staff', 'Teacher'];
    jest.spyOn(reflector, 'getAllAndOverride').mockImplementation((key: unknown) => {
      if (key === PERMISSION_KEY) return { resource: 'students', action: 'view' };
      if (key === ABSENCE_QUEUE_ACCESS_KEY) return roles;
      return undefined;
    });
    guard = new PermissionGuard(reflector, identity as never, undefined, dataScope as never);
  });
  afterEach(() => flags());

  it('with the switch off, a refused caller stays refused and no scope is read', async () => {
    flags('off');
    dataScope.resolveScope.mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: 'Staff' });
    await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
    flags();
    await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
    expect(dataScope.resolveScope).not.toHaveBeenCalled();
  });

  it('with the switch on, lets through only the roles the route names', async () => {
    flags('on');
    for (const role of ['Staff', 'Teacher']) {
      dataScope.resolveScope.mockResolvedValue({ type: 'school', schoolId: SCHOOL, role });
      await expect(guard.canActivate(ctx())).resolves.toBe(true);
    }
    for (const role of ['Accountant', 'Nurse', 'Parent', 'Student']) {
      dataScope.resolveScope.mockResolvedValue({ type: 'school', schoolId: SCHOOL, role });
      await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
    }
    roles = ['Staff'];
    dataScope.resolveScope.mockResolvedValue({ type: 'section', schoolId: SCHOOL, role: 'Teacher' });
    await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('with the switch on, lets a Staff member through only when office staff at the school', async () => {
    flags('on');
    dataScope.resolveScope.mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: 'Staff' });
    for (const staffRole of ['contractor', 'it_staff', 'librarian', 'support_staff']) {
      identity.getStaffIfExists.mockResolvedValue(staffAs(staffRole));
      await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
    }
    identity.getStaffIfExists.mockResolvedValue(staffAs('admin_staff'));
    await expect(guard.canActivate(ctx())).resolves.toBe(true);
    expect(identity.getOwnStaffId).toHaveBeenLastCalledWith('u1', expect.objectContaining({ tenantId: 't1', jwtToken: 'tok' }));
    identity.getOwnStaffId.mockResolvedValue({ failed: true });
    await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('grants nothing on an unmarked route or when the scope cannot be read', async () => {
    flags('on');
    roles = undefined;
    dataScope.resolveScope.mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: 'Staff' });
    await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
    roles = ['Staff'];
    dataScope.resolveScope.mockRejectedValue(new Error('down'));
    await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(ForbiddenException);
  });
});
