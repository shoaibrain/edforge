import { BadRequestException, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionGuard } from './permission.guard';
import { RolesService } from '../../roles/roles.service';
import { DynamoDBClientService } from '../services/dynamodb-client.service';

type Perm = {
  resource: string;
  action: string;
  schoolIdParam?: string;
  verifyDynamoRole?: boolean;
  allowAnySchool?: boolean;
  alternatives?: Array<{ resource: string; action: string }>;
};

const ctxFor = (
  user: unknown,
  params: Record<string, unknown> = {},
  query: Record<string, unknown> = {},
  body: Record<string, unknown> = {},
  method?: string,
): ExecutionContext =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ user, params, query, body, method, headers: {} }) }),
    getHandler: () => undefined,
    getClass: () => undefined,
  }) as unknown as ExecutionContext;

function makeGuard(
  permission: Perm | undefined,
  opts: {
    dbUser?: unknown;
    checkResult?: { allowed: boolean; reason?: string };
    anySchoolResult?: { allowed: boolean; schoolId?: string; reason?: string };
  } = {},
) {
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue(permission) } as unknown as Reflector;
  const rolesService = {
    checkPermission: jest.fn().mockResolvedValue(opts.checkResult ?? { allowed: true }),
    checkPermissionAnySchool: jest.fn().mockResolvedValue(opts.anySchoolResult ?? { allowed: false, reason: 'no active role' }),
  } as unknown as RolesService;
  const getItem = jest.fn().mockResolvedValue(opts.dbUser);
  const dynamoDBClient = {
    getSystemClient: jest.fn().mockReturnValue({}),
    getItem,
    getClient: jest.fn().mockResolvedValue({}),
  } as unknown as DynamoDBClientService;
  return { guard: new PermissionGuard(reflector, rolesService, dynamoDBClient), getItem, rolesService };
}

const admin = { globalRole: 'TenantAdmin', userId: 'admin-1', tenantId: 'tenant-1', email: 'a@test.edu' };
const teacher = { globalRole: 'TenantUser', userId: 'u-1', tenantId: 'tenant-1', email: 't@test.edu' };

describe('PermissionGuard (identity)', () => {
  it('passes when no @RequirePermission decorator is present', async () => {
    const { guard } = makeGuard(undefined);
    await expect(guard.canActivate(ctxFor(teacher))).resolves.toBe(true);
  });

  it('throws ForbiddenException when unauthenticated', async () => {
    const { guard } = makeGuard({ resource: 'students', action: 'view' });
    await expect(guard.canActivate(ctxFor(undefined))).rejects.toThrow(ForbiddenException);
  });

  it('TenantAdmin bypasses without a DB check when verifyDynamoRole is not set', async () => {
    const { guard, getItem } = makeGuard({ resource: 'students', action: 'delete' });
    await expect(guard.canActivate(ctxFor(admin))).resolves.toBe(true);
    expect(getItem).not.toHaveBeenCalled();
  });

  // PPL.6 — a recently-demoted admin holding a still-valid JWT must be re-checked
  // against DDB for sensitive operations and denied.
  describe('verifyDynamoRole (PPL.6)', () => {
    it('DENIES a TenantAdmin JWT when DDB shows the user was demoted to TenantUser', async () => {
      const { guard } = makeGuard(
        { resource: 'students', action: 'delete', verifyDynamoRole: true },
        { dbUser: { globalRole: 'TenantUser' } },
      );
      await expect(guard.canActivate(ctxFor(admin))).rejects.toThrow(ForbiddenException);
    });

    it('DENIES when the DDB user record is missing', async () => {
      const { guard } = makeGuard(
        { resource: 'students', action: 'delete', verifyDynamoRole: true },
        { dbUser: null },
      );
      await expect(guard.canActivate(ctxFor(admin))).rejects.toThrow(ForbiddenException);
    });

    it('ALLOWS when DDB still confirms TenantAdmin, scoping the lookup to the user', async () => {
      const { guard, getItem } = makeGuard(
        { resource: 'students', action: 'delete', verifyDynamoRole: true },
        { dbUser: { globalRole: 'TenantAdmin' } },
      );
      await expect(guard.canActivate(ctxFor(admin))).resolves.toBe(true);
      expect(getItem).toHaveBeenCalledWith(expect.anything(), 'tenant-1', 'USER#admin-1');
    });
  });

  it('delegates a non-admin to RolesService.checkPermission (allow)', async () => {
    const { guard, rolesService } = makeGuard(
      { resource: 'grades', action: 'view', schoolIdParam: 'schoolId' },
      { checkResult: { allowed: true } },
    );
    await expect(guard.canActivate(ctxFor(teacher, { schoolId: 'school-1' }))).resolves.toBe(true);
    expect(rolesService.checkPermission).toHaveBeenCalled();
  });

  it('denies a non-admin when RolesService.checkPermission denies', async () => {
    const { guard } = makeGuard(
      { resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' },
      { checkResult: { allowed: false, reason: 'not granted' } },
    );
    await expect(guard.canActivate(ctxFor(teacher, { schoolId: 'school-1' }))).rejects.toThrow(ForbiddenException);
  });

  it('denies a non-admin when no school context is resolvable', async () => {
    const { guard } = makeGuard({ resource: 'grades', action: 'view' });
    await expect(guard.canActivate(ctxFor(teacher, {}))).rejects.toThrow(ForbiddenException);
  });

  // B1 — cross-school IDOR protection when schoolId appears in multiple sources
  describe('schoolId consistency (B1)', () => {
    it('rejects query.schoolId vs body.schoolId mismatch with 400 SCHOOL_ID_MISMATCH before checkPermission', async () => {
      const { guard, rolesService } = makeGuard({ resource: 'calendar', action: 'edit', schoolIdParam: 'schoolId' });
      await expect(
        guard.canActivate(ctxFor(teacher, {}, { schoolId: 'school-a' }, { schoolId: 'school-b' })),
      ).rejects.toMatchObject({ response: { code: 'SCHOOL_ID_MISMATCH' } });
      expect(rolesService.checkPermission).not.toHaveBeenCalled();
    });

    it('rejects params.schoolId vs body.schoolId mismatch even for TenantAdmin', async () => {
      const { guard } = makeGuard({ resource: 'calendar', action: 'edit', schoolIdParam: 'schoolId' });
      await expect(
        guard.canActivate(ctxFor(admin, { schoolId: 'school-a' }, {}, { schoolId: 'school-b' })),
      ).rejects.toMatchObject({ response: { code: 'SCHOOL_ID_MISMATCH' } });
    });

    it('rejects array query.schoolId and non-string body.schoolId with 400 INVALID_SCHOOL_ID', async () => {
      const { guard } = makeGuard({ resource: 'calendar', action: 'edit', schoolIdParam: 'schoolId' });
      await expect(
        guard.canActivate(ctxFor(teacher, {}, { schoolId: ['school-a', 'school-b'] })),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        guard.canActivate(ctxFor(teacher, {}, {}, { schoolId: 12345 })),
      ).rejects.toMatchObject({ response: { code: 'INVALID_SCHOOL_ID' } });
    });

    it.each(['GET', 'HEAD'])('a %s takes no schoolId from the body: missing school is refused, nothing checked', async (method) => {
      const { guard, rolesService } = makeGuard({ resource: 'staff', action: 'view', schoolIdParam: 'schoolId' });
      await expect(guard.canActivate(ctxFor(teacher, {}, {}, { schoolId: 'school-a' }, method))).rejects.toBeInstanceOf(ForbiddenException);
      expect(rolesService.checkPermission).not.toHaveBeenCalled();
    });

    it('a GET authorizes the query school and ignores a different body school', async () => {
      const { guard, rolesService } = makeGuard({ resource: 'staff', action: 'view', schoolIdParam: 'schoolId' });
      await expect(guard.canActivate(ctxFor(teacher, {}, { schoolId: 'school-a' }, { schoolId: 'school-b' }, 'GET'))).resolves.toBe(true);
      expect(rolesService.checkPermission).toHaveBeenCalledWith(expect.objectContaining({ schoolId: 'school-a' }), expect.anything());
    });

    it('a POST still takes the school from the body', async () => {
      const { guard, rolesService } = makeGuard({ resource: 'calendar', action: 'edit', schoolIdParam: 'schoolId' });
      await expect(guard.canActivate(ctxFor(teacher, {}, {}, { schoolId: 'school-a' }, 'POST'))).resolves.toBe(true);
      expect(rolesService.checkPermission).toHaveBeenCalledWith(expect.objectContaining({ schoolId: 'school-a' }), expect.anything());
    });

    it('allows matching query.schoolId and body.schoolId', async () => {
      const { guard, rolesService } = makeGuard({ resource: 'calendar', action: 'edit', schoolIdParam: 'schoolId' });
      await expect(
        guard.canActivate(ctxFor(teacher, {}, { schoolId: 'school-a' }, { schoolId: 'school-a' })),
      ).resolves.toBe(true);
      expect(rolesService.checkPermission).toHaveBeenCalledWith(
        expect.objectContaining({ schoolId: 'school-a' }),
        expect.anything(),
      );
    });
  });

  // B3b — tenant-wide read back-compat (allowAnySchool)
  describe('allowAnySchool (B3b)', () => {
    it('allows when schoolId is omitted and checkPermissionAnySchool allows', async () => {
      const { guard, rolesService } = makeGuard(
        { resource: 'calendar', action: 'view', schoolIdParam: 'schoolId', allowAnySchool: true },
        { anySchoolResult: { allowed: true, schoolId: 'school-a' } },
      );
      await expect(guard.canActivate(ctxFor(teacher, {}, {}))).resolves.toBe(true);
      expect(rolesService.checkPermissionAnySchool).toHaveBeenCalledWith(
        'calendar',
        'view',
        expect.objectContaining({ userId: 'u-1', tenantId: 'tenant-1' }),
      );
    });

    it('denies when schoolId is omitted and checkPermissionAnySchool denies', async () => {
      const { guard } = makeGuard(
        { resource: 'calendar', action: 'view', schoolIdParam: 'schoolId', allowAnySchool: true },
        { anySchoolResult: { allowed: false, reason: 'no active role' } },
      );
      await expect(guard.canActivate(ctxFor(teacher, {}, {}))).rejects.toThrow(ForbiddenException);
    });

    it('still enforces exact school scope when schoolId IS provided', async () => {
      const { guard, rolesService } = makeGuard(
        { resource: 'calendar', action: 'view', schoolIdParam: 'schoolId', allowAnySchool: true },
        { checkResult: { allowed: false, reason: 'no role at school-b' } },
      );
      await expect(
        guard.canActivate(ctxFor(teacher, {}, { schoolId: 'school-b' })),
      ).rejects.toThrow(ForbiddenException);
      expect(rolesService.checkPermissionAnySchool).not.toHaveBeenCalled();
    });
  });

  describe('alternatives (R4B-11 shift-profile: calendar:view OR scheduling:view)', () => {
    const perm = { resource: 'calendar', action: 'view', alternatives: [{ resource: 'scheduling', action: 'view' }] };

    it('passes when only the alternative is held', async () => {
      const { guard, rolesService } = makeGuard(perm);
      (rolesService.checkPermission as jest.Mock)
        .mockResolvedValueOnce({ allowed: false, reason: 'no calendar:view' })
        .mockResolvedValueOnce({ allowed: true });
      await expect(guard.canActivate(ctxFor(teacher, { schoolId: 'school-a' }))).resolves.toBe(true);
      expect((rolesService.checkPermission as jest.Mock).mock.calls.map((c) => `${c[0].resource}:${c[0].action}`)).toEqual(['calendar:view', 'scheduling:view']);
    });

    it('stops at the first permission held', async () => {
      const { guard, rolesService } = makeGuard(perm, { checkResult: { allowed: true } });
      await expect(guard.canActivate(ctxFor(teacher, { schoolId: 'school-a' }))).resolves.toBe(true);
      expect(rolesService.checkPermission).toHaveBeenCalledTimes(1);
    });

    it('denies when neither is held', async () => {
      const { guard } = makeGuard(perm, { checkResult: { allowed: false, reason: 'none' } });
      await expect(guard.canActivate(ctxFor(teacher, { schoolId: 'school-a' }))).rejects.toThrow(ForbiddenException);
    });
  });
});
