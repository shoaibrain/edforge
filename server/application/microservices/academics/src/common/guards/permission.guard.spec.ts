import { Test, TestingModule } from '@nestjs/testing';
import { ExecutionContext, ForbiddenException, BadRequestException, ConflictException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionGuard } from './permission.guard';
import { IdentityClientService } from '../services/identity-client.service';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';

// Mock AuditLoggerService (instantiated inline in the guard, not injected)
jest.mock('@app/logger', () => ({
  AuditLoggerService: jest.fn().mockImplementation(() => ({
    logPermissionDenied: jest.fn(),
  })),
}));

describe('PermissionGuard', () => {
  let guard: PermissionGuard;
  let reflector: Reflector;
  let identityClient: jest.Mocked<IdentityClientService>;

  const mockUser = {
    userId: 'user-1',
    tenantId: 'tenant-1',
    email: 'teacher@school.org',
    globalRole: 'StandardUser',
  };

  const mockTenantAdmin = {
    userId: 'admin-1',
    tenantId: 'tenant-1',
    email: 'admin@school.org',
    globalRole: 'TenantAdmin',
  };

  function createMockContext(
    user: any,
    params: Record<string, string> = {},
    query: Record<string, string> = {},
    body: Record<string, string> = {},
    method = 'GET',
  ): ExecutionContext {
    const request = {
      user,
      params,
      query,
      body,
      path: '/academics/grades',
      method,
      headers: { authorization: 'Bearer test-token' },
    };
    return {
      switchToHttp: () => ({
        getRequest: () => request,
      }),
      getHandler: () => jest.fn(),
      getClass: () => jest.fn(),
    } as unknown as ExecutionContext;
  }

  beforeEach(async () => {
    identityClient = {
      checkPermission: jest.fn(),
      checkPermissionAnySchool: jest.fn(),
    } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PermissionGuard,
        { provide: Reflector, useValue: new Reflector() },
        { provide: IdentityClientService, useValue: identityClient },
      ],
    }).compile();

    guard = module.get<PermissionGuard>(PermissionGuard);
    reflector = module.get<Reflector>(Reflector);
  });

  it('should allow when no @RequirePermission decorator is set', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(undefined);

    const context = createMockContext(mockUser);
    expect(await guard.canActivate(context)).toBe(true);
  });

  it('should throw ForbiddenException when no user on request', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
      resource: 'grades',
      action: 'view',
    });

    const context = createMockContext(null);
    await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
  });

  it('should bypass permission check for TenantAdmin', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
      resource: 'grades',
      action: 'view',
    });

    const context = createMockContext(mockTenantAdmin);
    expect(await guard.canActivate(context)).toBe(true);
    expect(identityClient.checkPermission).not.toHaveBeenCalled();
  });

  it('should throw BadRequestException when schoolId is missing', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
      resource: 'grades',
      action: 'view',
    });

    const context = createMockContext(mockUser, {}, {}, {});
    await expect(guard.canActivate(context)).rejects.toThrow(BadRequestException);
    await expect(guard.canActivate(context)).rejects.toThrow(
      'Missing required parameter: schoolId',
    );
  });

  describe('allowAnySchool (#1628 R4B-12)', () => {
    beforeEach(() => {
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource: 'exams', action: 'view', allowAnySchool: true });
    });

    it('allows a non-admin with no schoolId who holds the permission at any school', async () => {
      identityClient.checkPermissionAnySchool.mockResolvedValue({ allowed: true });
      expect(await guard.canActivate(createMockContext(mockUser))).toBe(true);
      expect(identityClient.checkPermissionAnySchool).toHaveBeenCalledWith('user-1', 'exams', 'view', expect.objectContaining({ tenantId: 'tenant-1' }));
      expect(identityClient.checkPermission).not.toHaveBeenCalled();
    });

    it('refuses with 403, not 400, when the caller holds it nowhere', async () => {
      identityClient.checkPermissionAnySchool.mockResolvedValue({ allowed: false });
      await expect(guard.canActivate(createMockContext(mockUser))).rejects.toThrow(ForbiddenException);
    });

    it('caches the decision per user, resource and action', async () => {
      identityClient.checkPermissionAnySchool.mockResolvedValue({ allowed: true });
      await guard.canActivate(createMockContext(mockUser));
      await guard.canActivate(createMockContext(mockUser));
      expect(identityClient.checkPermissionAnySchool).toHaveBeenCalledTimes(1);
    });

    it('a schoolId on the request still uses the per-school check', async () => {
      identityClient.checkPermission.mockResolvedValue({ allowed: true });
      expect(await guard.canActivate(createMockContext(mockUser, {}, { schoolId: 'school-1' }))).toBe(true);
      expect(identityClient.checkPermissionAnySchool).not.toHaveBeenCalled();
    });
  });

  it('should extract schoolId from params', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
      resource: 'grades',
      action: 'view',
    });
    identityClient.checkPermission.mockResolvedValue({ allowed: true });

    const context = createMockContext(mockUser, { schoolId: 'school-1' });
    expect(await guard.canActivate(context)).toBe(true);
    expect(identityClient.checkPermission).toHaveBeenCalledWith(
      'user-1',
      'grades',
      'view',
      'school-1',
      expect.objectContaining({ userId: 'user-1', tenantId: 'tenant-1' }),
    );
  });

  it('should extract schoolId from query', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
      resource: 'attendance',
      action: 'create',
    });
    identityClient.checkPermission.mockResolvedValue({ allowed: true });

    const context = createMockContext(mockUser, {}, { schoolId: 'school-2' });
    expect(await guard.canActivate(context)).toBe(true);
    expect(identityClient.checkPermission).toHaveBeenCalledWith(
      'user-1',
      'attendance',
      'create',
      'school-2',
      expect.any(Object),
    );
  });

  it('should extract schoolId from body', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
      resource: 'enrollment',
      action: 'edit',
    });
    identityClient.checkPermission.mockResolvedValue({ allowed: true });

    const context = createMockContext(mockUser, {}, {}, { schoolId: 'school-3' }, 'POST');
    expect(await guard.canActivate(context)).toBe(true);
  });

  it.each(['GET', 'HEAD'])('a %s takes no schoolId from the body: missing school is refused, nothing checked', async (method) => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource: 'attendance', action: 'view' });
    identityClient.checkPermission.mockResolvedValue({ allowed: true });
    await expect(guard.canActivate(createMockContext(mockUser, {}, {}, { schoolId: 'school-3' }, method))).rejects.toThrow(BadRequestException);
    expect(identityClient.checkPermission).not.toHaveBeenCalled();
  });

  it('a GET authorizes the query school and ignores a different body school', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource: 'attendance', action: 'view' });
    identityClient.checkPermission.mockResolvedValue({ allowed: true });
    expect(await guard.canActivate(createMockContext(mockUser, {}, { schoolId: 'school-1' }, { schoolId: 'school-2' }))).toBe(true);
    expect(identityClient.checkPermission).toHaveBeenCalledWith('user-1', 'attendance', 'view', 'school-1', expect.any(Object));
  });

  it('should use custom schoolIdParam when specified', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
      resource: 'grades',
      action: 'view',
      schoolIdParam: 'targetSchool',
    });
    identityClient.checkPermission.mockResolvedValue({ allowed: true });

    const context = createMockContext(mockUser, {}, { targetSchool: 'school-custom' });
    expect(await guard.canActivate(context)).toBe(true);
    expect(identityClient.checkPermission).toHaveBeenCalledWith(
      'user-1',
      'grades',
      'view',
      'school-custom',
      expect.any(Object),
    );
  });

  it('should deny when identity service returns allowed: false', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
      resource: 'grades',
      action: 'delete',
    });
    identityClient.checkPermission.mockResolvedValue({
      allowed: false,
      reason: 'Role Teacher does not have grades:delete',
    });

    const context = createMockContext(mockUser, { schoolId: 'school-1' });
    await expect(guard.canActivate(context)).rejects.toThrow(
      'Permission denied: grades:delete',
    );
  });

  it('should allow when identity service returns allowed: true', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
      resource: 'grades',
      action: 'edit',
    });
    identityClient.checkPermission.mockResolvedValue({ allowed: true });

    const context = createMockContext(mockUser, { schoolId: 'school-1' });
    expect(await guard.canActivate(context)).toBe(true);
  });

  it('should reject conflicting schoolId values across params, query, and body with 400 SCHOOL_ID_MISMATCH (B1)', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
      resource: 'grades',
      action: 'view',
    });
    identityClient.checkPermission.mockResolvedValue({ allowed: true });

    const conflicting = createMockContext(
      mockUser,
      { schoolId: 'from-params' },
      { schoolId: 'from-query' },
      { schoolId: 'from-body' },
    );
    await expect(guard.canActivate(conflicting)).rejects.toMatchObject({
      response: { code: 'SCHOOL_ID_MISMATCH' },
    });
    expect(identityClient.checkPermission).not.toHaveBeenCalled();

    // Consistent schoolId across params, query, and body is allowed
    const matching = createMockContext(
      mockUser,
      { schoolId: 'school-1' },
      { schoolId: 'school-1' },
      { schoolId: 'school-1' },
    );
    await expect(guard.canActivate(matching)).resolves.toBe(true);
    expect(identityClient.checkPermission).toHaveBeenCalledWith(
      'user-1',
      'grades',
      'view',
      'school-1',
      expect.any(Object),
    );
  });

  describe('R4B-8 — archived school', () => {
    const SCHOOL = 'school-arch';
    const archived = { allowed: false, reason: 'SCHOOL_ARCHIVED' };

    it('maps identity\'s SCHOOL_ARCHIVED to 409 for a write, and does not cache it as a denial', async () => {
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource: 'grades', action: 'edit' });
      identityClient.checkPermission.mockResolvedValueOnce(archived).mockResolvedValueOnce({ allowed: true });
      const err: any = await guard.canActivate(createMockContext(mockUser, { schoolId: SCHOOL })).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ code: 'SCHOOL_ARCHIVED' });
    });

    it('refuses a TenantAdmin write at an archived school, and remembers the answer for the school', async () => {
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource: 'grades', action: 'create' });
      identityClient.checkPermission.mockResolvedValue(archived);
      await expect(guard.canActivate(createMockContext(mockTenantAdmin, { schoolId: SCHOOL }))).rejects.toThrow(ConflictException);
      await expect(guard.canActivate(createMockContext(mockTenantAdmin, { schoolId: SCHOOL }))).rejects.toThrow(ConflictException);
      expect(identityClient.checkPermission).toHaveBeenCalledTimes(1);
      expect(identityClient.checkPermission).toHaveBeenCalledWith('admin-1', 'grades', 'create', SCHOOL, expect.objectContaining({ tenantId: 'tenant-1' }));
    });

    it('lets a TenantAdmin write at a live school through, asking identity once per school', async () => {
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource: 'grades', action: 'edit' });
      identityClient.checkPermission.mockResolvedValue({ allowed: true });
      expect(await guard.canActivate(createMockContext(mockTenantAdmin, { schoolId: SCHOOL }))).toBe(true);
      expect(await guard.canActivate(createMockContext(mockTenantAdmin, { schoolId: SCHOOL }))).toBe(true);
      expect(identityClient.checkPermission).toHaveBeenCalledTimes(1);
    });

    it('never asks identity for a TenantAdmin read', async () => {
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource: 'grades', action: 'view' });
      expect(await guard.canActivate(createMockContext(mockTenantAdmin, { schoolId: SCHOOL }))).toBe(true);
      expect(identityClient.checkPermission).not.toHaveBeenCalled();
    });

    it('lets a TenantAdmin write through when identity cannot answer', async () => {
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource: 'grades', action: 'edit' });
      identityClient.checkPermission.mockResolvedValue({ allowed: false, reason: 'Permission check unavailable — access denied (fail-closed)' });
      expect(await guard.canActivate(createMockContext(mockTenantAdmin, { schoolId: SCHOOL }))).toBe(true);
    });
  });

  it('answers 503 and remembers nothing when the identity check does not answer', async () => {
    jest.spyOn(reflector, 'getAllAndOverride').mockImplementation((key) => (key === PERMISSION_KEY ? { resource: 'grades', action: 'view' } : undefined));
    identityClient.checkPermission
      .mockResolvedValueOnce({ allowed: false, reason: 'Permission check unavailable' })
      .mockResolvedValueOnce({ allowed: true });
    const context = createMockContext(mockUser, { schoolId: 'school-1' });

    await expect(guard.canActivate(context)).rejects.toMatchObject({ status: 503 });
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });
});

