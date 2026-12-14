/**
 * Permission Matrix Integration Tests
 *
 * Validates the PermissionGuard behavior for every resource:action × role combination.
 * Uses the backend DEFAULT_ROLE_PERMISSIONS as source of truth to verify expected outcomes.
 *
 * This catches:
 * - TenantAdmin bypass regressions
 * - Missing permissions for a role
 * - Incorrect deny for a role that should have access
 * - Incorrect allow for a role that should not have access
 */

import { Test, TestingModule } from '@nestjs/testing';
import * as fs from 'fs';
import * as path from 'path';
import { permissionActionSchema } from '@aibrains/shared-types';
import { DEFAULT_ROLE_PERMISSIONS as IDENTITY_DEFAULTS } from '../../../../identity/src/common/entities/role-assignment.entity';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionGuard } from './permission.guard';
import { IdentityClientService } from '../services/identity-client.service';

// Mock AuditLoggerService
jest.mock('@app/logger', () => ({
  AuditLoggerService: jest.fn().mockImplementation(() => ({
    logPermissionDenied: jest.fn(),
  })),
}));

// ============================================================================
// ROLE PERMISSION MATRIX (mirrors DEFAULT_ROLE_PERMISSIONS from identity service)
// ============================================================================

/**
 * Maps each role to the resource:action pairs they should have access to.
 * Wildcard `*` means all standard CRUD actions (view, create, edit, delete).
 */
const ROLE_PERMISSIONS: Record<string, string[]> = {
  Principal: [
    'students:*', 'grades:*', 'attendance:*', 'courses:*',
    'scheduling:*', 'enrollment:*', 'calendar:view', 'classwork:view',
    'exams:*', 'exam-scores:*', 'result-cards:*',
  ],
  VicePrincipal: [
    'students:view', 'students:edit',
    'grades:view', 'grades:create', 'grades:edit',
    'attendance:*',
    'courses:view',
    'scheduling:view', 'scheduling:edit',
    'enrollment:view', 'enrollment:edit',
    'calendar:view', 'classwork:view',
    'exams:view', 'exams:create', 'exams:update', 'exams:transition',
    'exam-scores:enter',
    'result-cards:view', 'result-cards:update', 'result-cards:publish',
  ],
  Teacher: [
    'students:view',
    'grades:view', 'grades:create', 'grades:edit',
    'attendance:view', 'attendance:create', 'attendance:edit',
    'courses:view',
    'scheduling:view',
    'calendar:view', 'classwork:view',
    'exams:view',
    'enrollment:view',
    'exam-scores:enter',
  ],
  Staff: [
    'students:view',
    'attendance:view',
    'scheduling:view',
    'calendar:view', 'classwork:view',
  ],
  Counselor: [
    'students:view',
    'scheduling:view',
    'calendar:view', 'classwork:view',
  ],
  Nurse: [
    'students:view',
    'calendar:view',
  ],
  Accountant: [
    'students:view',
    'calendar:view',
  ],
};

/** All resource:action pairs used in academics controllers */
const ALL_ENDPOINT_PERMISSIONS = [
  // Students
  { resource: 'students', action: 'view' },
  { resource: 'students', action: 'create' },
  { resource: 'students', action: 'edit' },
  { resource: 'students', action: 'delete' },
  // Courses
  { resource: 'courses', action: 'view' },
  { resource: 'courses', action: 'create' },
  { resource: 'courses', action: 'edit' },
  { resource: 'courses', action: 'delete' },
  // Grades
  { resource: 'grades', action: 'view' },
  { resource: 'grades', action: 'create' },
  { resource: 'grades', action: 'edit' },
  // Attendance
  { resource: 'attendance', action: 'view' },
  { resource: 'attendance', action: 'create' },
  { resource: 'attendance', action: 'edit' },
  // Scheduling (Sections)
  { resource: 'scheduling', action: 'view' },
  { resource: 'scheduling', action: 'create' },
  { resource: 'scheduling', action: 'edit' },
  { resource: 'scheduling', action: 'delete' },
  // Calendar & Classwork (BE-PERM-0)
  { resource: 'calendar', action: 'view' },
  { resource: 'classwork', action: 'view' },
  // Enrollment
  { resource: 'enrollment', action: 'view' },
  { resource: 'enrollment', action: 'create' },
  { resource: 'enrollment', action: 'edit' },
  // Exams, marks and result cards (#1581 B1)
  { resource: 'exams', action: 'view' },
  { resource: 'exams', action: 'create' },
  { resource: 'exams', action: 'update' },
  { resource: 'exams', action: 'transition' },
  { resource: 'exams', action: 'delete' },
  { resource: 'exam-scores', action: 'enter' },
  { resource: 'result-cards', action: 'view' },
  { resource: 'result-cards', action: 'update' },
  { resource: 'result-cards', action: 'publish' },
];

/**
 * Resolve whether a role has access to a specific resource:action.
 * Handles wildcard expansion.
 */
function roleHasPermission(role: string, resource: string, action: string): boolean {
  const perms = ROLE_PERMISSIONS[role];
  if (!perms) return false;
  return perms.some((p) => {
    const [r, a] = p.split(':');
    if (r !== resource) return false;
    return a === '*' || a === action;
  });
}

// ============================================================================
// TEST HELPERS
// ============================================================================

function createMockContext(
  user: any,
  query: Record<string, string> = { schoolId: 'school-1' },
): ExecutionContext {
  const request = {
    user,
    params: {},
    query,
    body: {},
    path: '/academics/test',
    method: 'GET',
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

// ============================================================================
// TESTS
// ============================================================================

describe('Permission Matrix', () => {
  let guard: PermissionGuard;
  let reflector: Reflector;
  let identityClient: jest.Mocked<IdentityClientService>;

  beforeEach(async () => {
    identityClient = {
      checkPermission: jest.fn(),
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

  // --------------------------------------------------------------------------
  // TenantAdmin bypass for ALL endpoints
  // --------------------------------------------------------------------------
  describe('TenantAdmin bypass', () => {
    const adminUser = {
      userId: 'admin-1',
      tenantId: 'tenant-1',
      email: 'admin@school.org',
      globalRole: 'TenantAdmin',
    };

    // R4B-8: the RBAC check is bypassed; a write still asks identity once
    // whether the school is archived (remembered per school for a minute).
    it.each(ALL_ENDPOINT_PERMISSIONS)(
      'TenantAdmin should access $resource:$action (reads without an HTTP call)',
      async ({ resource, action }) => {
        jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource, action });
        identityClient.checkPermission.mockResolvedValue({ allowed: true });
        const context = createMockContext(adminUser);

        const result = await guard.canActivate(context);

        expect(result).toBe(true);
        expect(identityClient.checkPermission).toHaveBeenCalledTimes(['view', 'export'].includes(action) ? 0 : 1);
      },
    );
  });

  // --------------------------------------------------------------------------
  // Per-role permission matrix
  // --------------------------------------------------------------------------
  const roles = Object.keys(ROLE_PERMISSIONS);

  for (const role of roles) {
    describe(`${role} permissions`, () => {
      const user = {
        userId: `${role.toLowerCase()}-1`,
        tenantId: 'tenant-1',
        email: `${role.toLowerCase()}@school.org`,
        globalRole: 'StandardUser',
      };

      // Test each endpoint permission
      for (const { resource, action } of ALL_ENDPOINT_PERMISSIONS) {
        const shouldAllow = roleHasPermission(role, resource, action);
        const label = shouldAllow
          ? `should ALLOW ${resource}:${action}`
          : `should DENY ${resource}:${action}`;

        it(label, async () => {
          jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource, action });

          // Mock identity service to return expected result for this role
          identityClient.checkPermission.mockResolvedValue({
            allowed: shouldAllow,
            reason: shouldAllow ? undefined : `Role ${role} lacks ${resource}:${action}`,
          });

          const context = createMockContext(user);

          if (shouldAllow) {
            const result = await guard.canActivate(context);
            expect(result).toBe(true);
          } else {
            await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
          }

          // Verify the correct resource:action was checked
          expect(identityClient.checkPermission).toHaveBeenCalledWith(
            user.userId,
            resource,
            action,
            'school-1',
            expect.objectContaining({ userId: user.userId, tenantId: 'tenant-1' }),
          );
        });
      }
    });
  }

  // --------------------------------------------------------------------------
  // Permission cache behavior
  // --------------------------------------------------------------------------
  describe('Permission caching', () => {
    const user = {
      userId: 'teacher-1',
      tenantId: 'tenant-1',
      email: 'teacher@school.org',
      globalRole: 'StandardUser',
    };

    it('should use cached result on second call (same user, resource, action, school)', async () => {
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
        resource: 'grades',
        action: 'view',
      });
      identityClient.checkPermission.mockResolvedValue({ allowed: true });

      const context = createMockContext(user);

      // First call — hits identity service
      await guard.canActivate(context);
      expect(identityClient.checkPermission).toHaveBeenCalledTimes(1);

      // Second call — should use cache
      await guard.canActivate(context);
      expect(identityClient.checkPermission).toHaveBeenCalledTimes(1); // still 1
    });

    it('should NOT use cache for different resource:action', async () => {
      identityClient.checkPermission.mockResolvedValue({ allowed: true });

      // First call: grades:view
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
        resource: 'grades',
        action: 'view',
      });
      await guard.canActivate(createMockContext(user));

      // Second call: attendance:view (different resource)
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
        resource: 'attendance',
        action: 'view',
      });
      await guard.canActivate(createMockContext(user));

      expect(identityClient.checkPermission).toHaveBeenCalledTimes(2);
    });
  });

  // --------------------------------------------------------------------------
  // Completeness check: verify all roles have at least students:view
  // --------------------------------------------------------------------------
  describe('Exams (#1581 B1, D1/D2)', () => {
    it('the exam rows match identity DEFAULT_ROLE_PERMISSIONS', () => {
      for (const role of ['Principal', 'VicePrincipal', 'Teacher'] as const) {
        for (const resource of ['exams', 'exam-scores', 'result-cards']) {
          const identity = IDENTITY_DEFAULTS[role].filter((p) => p.startsWith(`${resource}:`));
          const actions = (perms: string[]) => perms.flatMap((p) => {
            const a = p.split(':')[1];
            return a === '*' ? ALL_ENDPOINT_PERMISSIONS.filter((e) => e.resource === resource).map((e) => e.action) : a.split(',');
          }).sort();
          expect(actions(ROLE_PERMISSIONS[role].filter((p) => p.startsWith(`${resource}:`)))).toEqual(actions(identity));
        }
      }
    });

    it('a Vice Principal cannot delete exams (D2)', () => {
      expect(roleHasPermission('VicePrincipal', 'exams', 'delete')).toBe(false);
      expect(roleHasPermission('Principal', 'exams', 'delete')).toBe(true);
    });

    it('every action an academics controller checks is a valid permission action (else identity answers 400)', () => {
      const src = path.join(__dirname, '..', '..');
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith('.controller.ts')) files.push(full);
        }
      };
      walk(src);
      const actions = new Set<string>();
      for (const f of files) {
        for (const m of fs.readFileSync(f, 'utf8').matchAll(/@RequirePermission\(\{\s*resource:\s*'[^']+',\s*action:\s*'([^']+)'/g)) actions.add(m[1]);
      }
      expect(actions.size).toBeGreaterThan(0);
      for (const a of actions) expect(permissionActionSchema.safeParse(a).success).toBe(true);
    });
  });

  describe('Completeness', () => {
    it('every role in the matrix should have students:view', () => {
      for (const role of roles) {
        expect(roleHasPermission(role, 'students', 'view')).toBe(true);
      }
    });

    it('no non-admin role should have a permission not in ALL_ENDPOINT_PERMISSIONS', () => {
      for (const role of roles) {
        const perms = ROLE_PERMISSIONS[role];
        for (const perm of perms) {
          const [resource, actionStr] = perm.split(':');
          const actions = actionStr === '*'
            ? ALL_ENDPOINT_PERMISSIONS.filter((e) => e.resource === resource).map((e) => e.action)
            : [actionStr];
          for (const action of actions) {
            const found = ALL_ENDPOINT_PERMISSIONS.some(
              (e) => e.resource === resource && e.action === action,
            );
            expect(found).toBe(true);
          }
        }
      }
    });
  });

  describe('schoolId consistency (B1)', () => {
    const makeReqCtx = (
      user: any,
      params: Record<string, unknown>,
      query: Record<string, unknown>,
      body: Record<string, unknown>,
    ): ExecutionContext =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({
            user,
            params,
            query,
            body,
            path: '/academics/test',
            method: 'POST',
            headers: { authorization: 'Bearer test-token' },
          }),
        }),
        getHandler: () => jest.fn(),
        getClass: () => jest.fn(),
      }) as unknown as ExecutionContext;

    const teacherUser = {
      userId: 'teacher-1',
      tenantId: 'tenant-1',
      email: 'teacher@school.org',
      globalRole: 'StandardUser',
    };

    it('rejects query.schoolId vs body.schoolId mismatch with 400 SCHOOL_ID_MISMATCH before checkPermission', async () => {
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource: 'exams', action: 'create' });
      await expect(
        guard.canActivate(makeReqCtx(teacherUser, {}, { schoolId: 'school-a' }, { schoolId: 'school-b' })),
      ).rejects.toMatchObject({ response: { code: 'SCHOOL_ID_MISMATCH' } });
      expect(identityClient.checkPermission).not.toHaveBeenCalled();
    });

    it('rejects array schoolId with 400 INVALID_SCHOOL_ID', async () => {
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ resource: 'exams', action: 'create' });
      await expect(
        guard.canActivate(makeReqCtx(teacherUser, {}, { schoolId: ['school-a', 'school-b'] }, {})),
      ).rejects.toMatchObject({ response: { code: 'INVALID_SCHOOL_ID' } });
      expect(identityClient.checkPermission).not.toHaveBeenCalled();
    });
  });
});
