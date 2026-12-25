/**
 * Only the tenant admin gives a role that asks for, approves or records money,
 * so nobody else can end up holding both sides of a money change.
 */
import { handlesMoney, RolesService } from './roles.service';
import { DEFAULT_ROLE_PERMISSIONS, type RoleAssignment } from '../common/entities/role-assignment.entity';
import type { RequestContext } from '../common/entities/base.entity';

const principal = { tenantId: 't1', userId: 'p-1', email: '', globalRole: 'TenantUser', jwtToken: 'j' } as RequestContext;
const SOON = '2030-01-01T00:00:00.000Z';
const LATER = '2031-01-01T00:00:00.000Z';
const row = (roles: string[], over: Record<string, unknown> = {}) => ({
  userId: 'u-2', schoolId: 's1', role: roles[0], roles, isActive: true, version: 1, permissionOverrides: [], ...over,
});
/** A temporary teacher who is also a temporary accountant. */
const both = () => row(['Teacher', 'Accountant'], { expiresAt: SOON });

function setup(target: ReturnType<typeof row> | null) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.includes('#p-1#') ? row(['Principal']) : target)),
    updateItem: jest.fn(async () => target),
    putItem: jest.fn(),
  };
  return { ddb, service: new RolesService(ddb as never, {} as never) };
}
const refused = { response: { reason: 'MONEY_ROLE_ADMIN_ONLY' } };

describe('money roles', () => {
  it('are the principal and the accountant', () => {
    const roles = Object.keys(DEFAULT_ROLE_PERMISSIONS) as RoleAssignment['role'][];
    expect(roles.filter(handlesMoney).sort()).toEqual(['Accountant', 'Principal']);
  });

  it('a principal cannot assign one', async () => {
    const { service, ddb } = setup(null);
    await expect(service.assignRole('u-2', { schoolId: 's1', role: 'Accountant' } as never, principal)).rejects.toMatchObject(refused);
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it.each([
    ['change a role to one', () => row(['Teacher']), (s: RolesService) => s.changeRole('u-2', 's1', { newRole: 'Accountant' } as never, principal)],
    ['update a role to one', () => row(['Teacher']), (s: RolesService) => s.updateRole('u-2', 's1', { role: 'Accountant' } as never, principal)],
    ['clear the end date by changing the other role', both, (s: RolesService) => s.changeRole('u-2', 's1', { newRole: 'Nurse' } as never, principal)],
    ['move the end date later while changing the other role', both, (s: RolesService) => s.changeRole('u-2', 's1', { newRole: 'Nurse', expiresAt: LATER } as never, principal)],
    ['remove the end date', both, (s: RolesService) => s.updateRole('u-2', 's1', { expiresAt: null } as never, principal)],
    ['remove the end date with a new role', both, (s: RolesService) => s.updateRole('u-2', 's1', { role: 'Nurse', expiresAt: null } as never, principal)],
    ['move the end date later with a new role', both, (s: RolesService) => s.updateRole('u-2', 's1', { role: 'Nurse', expiresAt: LATER } as never, principal)],
  ])('a principal cannot %s', async (_name, target, act) => {
    const { service, ddb } = setup(target());
    await expect(act(service)).rejects.toMatchObject(refused);
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });
});
