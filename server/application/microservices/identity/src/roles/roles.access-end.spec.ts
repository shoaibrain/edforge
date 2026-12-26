import { RolesService } from './roles.service';
import { MemoryRoleTable } from './memory-role-table.fixture';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';

const admin: RequestContext = { tenantId: 'tenant-1', userId: 'admin-user', globalRole: 'TenantAdmin', jwtToken: 'jwt', email: 'admin@test.edu' };
const SCHOOL = 'school-1';
const roleKey = EntityKeyBuilder.roleAssignment('user-1', SCHOOL);

async function setup(defaultTimezone: string) {
  const table = new MemoryRoleTable();
  await table.putItem({}, { tenantId: 'tenant-1', entityKey: EntityKeyBuilder.workspaceSettings(), regional: { defaultTimezone } });
  await table.putItem({}, { tenantId: 'tenant-1', entityKey: EntityKeyBuilder.user('user-1'), userId: 'user-1' });
  await table.putItem({}, { tenantId: 'tenant-1', entityKey: roleKey, entityType: 'ROLE_ASSIGNMENT', userId: 'user-1', schoolId: SCHOOL, role: 'Teacher', roles: ['Teacher'], isActive: true, version: 1 });
  const events = { publishSchoolRoleChanged: jest.fn().mockResolvedValue(undefined), publishRoleAssigned: jest.fn().mockResolvedValue(undefined) };
  return { table, service: new RolesService(table as never, events as never) };
}

describe('a role that ends on a chosen day', () => {
  afterEach(() => jest.useRealTimers());

  it.each([
    ['Asia/Kathmandu', '2026-12-31T18:14:59.999Z'],
    ['America/Chicago', '2027-01-01T05:59:59.999Z'],
  ])('lasts until that day ends in %s', async (zone, end) => {
    const { table, service } = await setup(zone);
    await service.updateRole('user-1', SCHOOL, { expiresAt: '2026-12-31T23:59:59.000Z' }, admin);
    expect(table.row('tenant-1', roleKey).expiresAt).toBe(end);

    jest.useFakeTimers({ now: new Date(end).getTime() - 1000, doNotFake: ['nextTick', 'queueMicrotask'] });
    expect((await service.getUserRoles('user-1', admin)).schoolRoles).toHaveLength(1);
    jest.setSystemTime(new Date(end).getTime() + 1000);
    expect((await service.getUserRoles('user-1', admin)).schoolRoles).toHaveLength(0);
  });

  it('is stored the same way when the role is assigned or changed', async () => {
    const { table, service } = await setup('Asia/Kathmandu');
    await service.changeRole('user-1', SCHOOL, { newRole: 'Staff', expiresAt: '2026-12-31T23:59:59.000Z' } as never, admin);
    expect(table.row('tenant-1', roleKey).expiresAt).toBe('2026-12-31T18:14:59.999Z');

    await table.putItem({}, { ...table.row('tenant-1', roleKey), tenantId: 'tenant-1', entityKey: roleKey, isActive: false } as never);
    await service.assignRole('user-1', { schoolId: SCHOOL, role: 'Teacher', expiresAt: '2027-01-15T23:59:59.000Z' } as never, admin);
    expect(table.row('tenant-1', roleKey).expiresAt).toBe('2027-01-15T18:14:59.999Z');
  });
});
