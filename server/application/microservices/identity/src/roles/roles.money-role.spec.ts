/**
 * Only the tenant admin gives a role that asks for, approves or records money,
 * so nobody else can end up holding both sides of a money change.
 */
import { handlesMoney, RolesService } from './roles.service';
import { DEFAULT_ROLE_PERMISSIONS, type RoleAssignment } from '../common/entities/role-assignment.entity';
import type { RequestContext } from '../common/entities/base.entity';

const ctx = (userId: string, globalRole = 'TenantUser') => ({ tenantId: 't1', userId, email: '', globalRole, jwtToken: 'j' }) as RequestContext;
const row = (role: string) => ({ role, roles: [role], isActive: true, permissionOverrides: [] });

function setup(targetRole = 'Teacher') {
  const ddb = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.includes('#p-1#') ? row('Principal') : row(targetRole))) };
  const service = new RolesService(ddb as never, {} as never);
  return service as unknown as { assertCanDelegate: (...a: unknown[]) => Promise<void> };
}
const give = (who: RequestContext, givingRole?: string, action = 'assign') => setup().assertCanDelegate(action, 'u-2', 's1', who, { givingRole });

describe('money roles', () => {
  it('are the principal and the accountant', () => {
    const roles = Object.keys(DEFAULT_ROLE_PERMISSIONS) as RoleAssignment['role'][];
    expect(roles.filter(handlesMoney).sort()).toEqual(['Accountant', 'Principal']);
  });

  it.each(['assign', 'update', 'change'])('a principal cannot %s one', async (action) => {
    await expect(give(ctx('p-1'), 'Accountant', action)).rejects.toMatchObject({ response: { reason: 'MONEY_ROLE_ADMIN_ONLY' } });
  });

  it('a principal still gives other roles, and the tenant admin gives any', async () => {
    await expect(give(ctx('p-1'), 'Teacher')).resolves.toBeUndefined();
    await expect(give(ctx('owner', 'TenantAdmin'), 'Accountant')).resolves.toBeUndefined();
  });
});
