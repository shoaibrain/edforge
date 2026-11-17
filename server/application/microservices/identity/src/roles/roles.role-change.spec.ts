/**
 * A role change keeps `roles[]` in step with `role`, and a row whose
 * `roles[]` was left stale by an older change never grants access through
 * the stale entry.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException } from '@nestjs/common';
import { RolesService } from './roles.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { effectiveSchoolRoles } from '../common/entities/role-assignment.entity';
import type { RequestContext } from '../common/entities/base.entity';

const admin: RequestContext = {
  tenantId: 'tenant-1',
  userId: 'admin-user',
  globalRole: 'TenantAdmin',
  jwtToken: 'jwt',
  email: 'admin@test.edu',
};
const user: RequestContext = { ...admin, userId: 'user-1', globalRole: 'TenantUser', email: 'u@test.edu' };

const row = (over: Record<string, unknown>) => ({
  tenantId: 'tenant-1',
  userId: 'user-1',
  schoolId: 'school-1',
  entityType: 'ROLE_ASSIGNMENT',
  entityKey: 'USER#user-1#ROLE#school-1',
  isActive: true,
  version: 1,
  ...over,
});

describe('role changes keep roles[] in step', () => {
  let service: RolesService;
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(),
    putItem: jest.fn(),
    updateItem: jest.fn(),
    query: jest.fn(),
  };

  /** The values and names of the last UpdateItem call. */
  const lastUpdate = () => {
    const call = ddb.updateItem.mock.calls.at(-1)!;
    return { expression: call[3] as string, values: call[4] as Record<string, unknown>, names: call[6] as Record<string, string> };
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    ddb.updateItem.mockImplementation(async (_c, _t, _k, _e, values) => row({ role: values[':role'], roles: values[':roles'] }));
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RolesService,
        { provide: DynamoDBClientService, useValue: ddb },
        { provide: IdentityEventsService, useValue: { publishSchoolRoleChanged: jest.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();
    service = module.get(RolesService);
  });

  describe('changeRole', () => {
    it('a single-role demotion replaces roles[] too', async () => {
      ddb.getItem.mockResolvedValue(row({ role: 'Accountant', roles: ['Accountant'] }));
      const res = await service.changeRole('user-1', 'school-1', { newRole: 'Teacher' } as any, admin);
      expect(lastUpdate().values).toMatchObject({ ':role': 'Teacher', ':roles': ['Teacher'] });
      expect(lastUpdate().expression).toContain('#roles = :roles');
      expect(lastUpdate().names['#roles']).toBe('roles');
      expect(res.roles).toEqual(['Teacher']);
    });

    it('swaps only the primary role and keeps the others', async () => {
      ddb.getItem.mockResolvedValue(row({ role: 'Principal', roles: ['Principal', 'Parent'] }));
      await service.changeRole('user-1', 'school-1', { newRole: 'Accountant' } as any, admin);
      // CORE-5.B99 — roles come from the grants, most senior first.
      expect(lastUpdate().values).toMatchObject({ ':role': 'Accountant', ':roles': ['Accountant', 'Parent'] });
    });

    it('the primary is the most senior of the result; a tie keeps the role already held', async () => {
      ddb.getItem.mockResolvedValue(row({ role: 'Principal', roles: ['Principal', 'Teacher'] }));
      await service.changeRole('user-1', 'school-1', { newRole: 'Accountant' } as any, admin);
      // Teacher and Accountant are both seniority 60; the grant held first wins.
      expect(lastUpdate().values).toMatchObject({ ':role': 'Teacher', ':roles': ['Teacher', 'Accountant'] });

      ddb.getItem.mockResolvedValue(row({ role: 'Principal', roles: ['Principal', 'Teacher'] }));
      await service.changeRole('user-1', 'school-1', { newRole: 'Staff' } as any, admin);
      expect(lastUpdate().values).toMatchObject({ ':role': 'Teacher', ':roles': ['Teacher', 'Staff'] });
      expect(lastUpdate().values[':gsi3sk']).toContain('Teacher');
    });

    it('refuses a role the user already holds at the school, primary or not', async () => {
      ddb.getItem.mockResolvedValue(row({ role: 'Principal', roles: ['Principal', 'Parent'] }));
      await expect(service.changeRole('user-1', 'school-1', { newRole: 'Parent' } as any, admin)).rejects.toThrow(
        ConflictException,
      );
      expect(ddb.updateItem).not.toHaveBeenCalled();
    });

    it('repairs a stale row: roles[] is rebuilt from role, not from the stale entry', async () => {
      ddb.getItem.mockResolvedValue(row({ role: 'Teacher', roles: ['Accountant'] }));
      await service.changeRole('user-1', 'school-1', { newRole: 'Staff' } as any, admin);
      expect(lastUpdate().values).toMatchObject({ ':role': 'Staff', ':roles': ['Staff'] });
    });
  });

  describe('updateRole', () => {
    it('a role update rewrites roles[] and the role index key', async () => {
      ddb.getItem.mockResolvedValue(row({ role: 'Accountant', roles: ['Accountant'] }));
      const res = await service.updateRole('user-1', 'school-1', { role: 'Teacher' } as any, admin);
      expect(lastUpdate().values).toMatchObject({ ':role': 'Teacher', ':roles': ['Teacher'] });
      expect(lastUpdate().values[':gsi3sk']).toContain('Teacher');
      expect(res.roles).toEqual(['Teacher']);
    });

    it('a promotion keeps the user\'s other roles', async () => {
      ddb.getItem.mockResolvedValue(row({ role: 'Teacher', roles: ['Teacher', 'Parent'] }));
      await service.updateRole('user-1', 'school-1', { role: 'Accountant' } as any, admin);
      expect(lastUpdate().values).toMatchObject({ ':role': 'Accountant', ':roles': ['Accountant', 'Parent'] });
    });

    it('an update without a role leaves roles[] alone', async () => {
      ddb.getItem.mockResolvedValue(row({ role: 'Teacher', roles: ['Teacher'] }));
      await service.updateRole('user-1', 'school-1', { departmentId: 'd-1' } as any, admin);
      expect(lastUpdate().values[':roles']).toBeUndefined();
      expect(lastUpdate().names['#roles']).toBeUndefined();
    });
  });

  describe('stale rows never grant through the stale entry', () => {
    it('effectiveSchoolRoles trusts roles[] only when it contains role', () => {
      expect(effectiveSchoolRoles({ role: 'Teacher', roles: ['Accountant'] } as any)).toEqual(['Teacher']);
      expect(effectiveSchoolRoles({ role: 'Accountant', roles: ['Teacher'] } as any)).toEqual(['Accountant']);
      expect(effectiveSchoolRoles({ role: 'Teacher', roles: ['Teacher', 'Accountant'] } as any)).toEqual([
        'Teacher',
        'Accountant',
      ]);
      expect(effectiveSchoolRoles({ role: 'Teacher', roles: [] } as any)).toEqual(['Teacher']);
      expect(effectiveSchoolRoles({ role: 'Teacher' } as any)).toEqual(['Teacher']);
    });

    it('a demoted Accountant left as role=Teacher, roles=[Accountant] has no billing permission', async () => {
      ddb.getItem.mockResolvedValue(row({ role: 'Teacher', roles: ['Accountant'] }));
      const billing = await service.checkPermission({ resource: 'billing', action: 'view', schoolId: 'school-1' } as any, user);
      expect(billing.allowed).toBe(false);
    });

    it('the role lookup answers the effective roles', async () => {
      ddb.getItem.mockResolvedValue(row({ role: 'Teacher', roles: ['Accountant'] }));
      const res = await service.getRole('user-1', 'school-1', admin);
      expect(res.roles).toEqual(['Teacher']);
    });
  });
});
