/**
 * CORE-3.B04 (SEC-03, POL-11 recommended default): role delegation, through
 * identity's real RolesService over the in-memory
 * role table. One row per hole, plus the legitimate Principal → Teacher path.
 */
import { createAccessHarness, SCHOOL, TENANT } from '../../../../test/access-harness';
import { RolesService } from './roles.service';
import { captureEmf } from '../../../../test/emf-capture';

const admin = { tenantId: TENANT, userId: 'tenant-admin', globalRole: 'TenantAdmin', jwtToken: 'admin-jwt' } as never;
const as = (userId: string) => ({ tenantId: TENANT, userId, globalRole: 'TenantUser', jwtToken: 'jwt' }) as never;

async function world() {
  const h = createAccessHarness({ service: 'identity' });
  const events = new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : async () => undefined) });
  const roles = new RolesService(h.table as never, events as never);
  await roles.assignRole('principal-a', { schoolId: SCHOOL, role: 'Principal' } as never, admin);
  await roles.assignRole('principal-b', { schoolId: SCHOOL, role: 'Principal' } as never, admin);
  await roles.assignRole('teacher-1', { schoolId: SCHOOL, role: 'Teacher' } as never, admin);
  await roles.assignRole('teacher-old', { schoolId: SCHOOL, role: 'Teacher' } as never, admin);
  await roles.deactivateRole('teacher-old', SCHOOL, { reason: 'left' } as never, admin);
  await roles.assignRole('principal-gone', { schoolId: SCHOOL, role: 'Principal' } as never, admin);
  await roles.deactivateRole('principal-gone', SCHOOL, { reason: 'left' } as never, admin);
  await roles.assignRole('principal-expired', { schoolId: SCHOOL, role: 'Principal', expiresAt: '2000-01-01T00:00:00.000Z' } as never, admin);
  return roles;
}

/** Each hole: what a non-TenantAdmin caller tries, and the reason the refusal gives. */
const HOLES: Array<[string, string, (r: Awaited<ReturnType<typeof world>>) => Promise<unknown>]> = [
  ['a deactivated Principal assigns a role', 'ASSIGNER_NOT_ACTIVE', (r) => r.assignRole('new-1', { schoolId: SCHOOL, role: 'Teacher' } as never, as('principal-gone'))],
  ['an expired Principal assigns a role', 'ASSIGNER_NOT_ACTIVE', (r) => r.assignRole('new-2', { schoolId: SCHOOL, role: 'Teacher' } as never, as('principal-expired'))],
  ['a Principal deactivates their own role', 'SELF_MUTATION', (r) => r.deactivateRole('principal-a', SCHOOL, { reason: 'x' } as never, as('principal-a'))],
  ['a Principal deactivates a peer Principal', 'TARGET_NOT_JUNIOR', (r) => r.deactivateRole('principal-b', SCHOOL, { reason: 'x' } as never, as('principal-a'))],
  ['a Principal changes a peer Principal to Teacher', 'TARGET_NOT_JUNIOR', (r) => r.changeRole('principal-b', SCHOOL, { newRole: 'Teacher' } as never, as('principal-a'))],
  ['a Principal sends a billing allow with a role change', 'OVERRIDES_ADMIN_ONLY', (r) => r.changeRole('teacher-1', SCHOOL, { newRole: 'VicePrincipal', permissionOverrides: [{ resource: 'billing', action: 'create', effect: 'allow' }] } as never, as('principal-a'))],
  ['a Principal sends a student export allow with a role change', 'OVERRIDES_ADMIN_ONLY', (r) => r.changeRole('teacher-1', SCHOOL, { newRole: 'VicePrincipal', permissionOverrides: [{ resource: 'students', action: 'export', effect: 'allow' }] } as never, as('principal-a'))],
  ['a Principal sends a deny with a role change', 'OVERRIDES_ADMIN_ONLY', (r) => r.changeRole('teacher-1', SCHOOL, { newRole: 'VicePrincipal', permissionOverrides: [{ resource: 'grades', action: 'view', effect: 'deny' }] } as never, as('principal-a'))],
  ['a Principal sends an empty override list with a role change', 'OVERRIDES_ADMIN_ONLY', (r) => r.changeRole('teacher-1', SCHOOL, { newRole: 'VicePrincipal', permissionOverrides: [] } as never, as('principal-a'))],
  ['a Principal reactivates a deactivated role', 'REACTIVATION_ADMIN_ONLY', (r) => r.assignRole('teacher-old', { schoolId: SCHOOL, role: 'Teacher' } as never, as('principal-a'))],
  [
    'a Principal grants permission overrides',
    'OVERRIDES_ADMIN_ONLY',
    (r) => r.assignRole('new-3', { schoolId: SCHOOL, role: 'Teacher', permissionOverrides: [{ resource: 'billing', action: 'manage', effect: 'allow' }] } as never, as('principal-a')),
  ],
];

describe('delegation guard (CORE-3.B04)', () => {
  it.each(HOLES)('%s is DELEGATION_DENIED (%s)', async (_n, reason, attempt) => {
    const w = await world();
    const emf = captureEmf();
    try {
      await expect(attempt(w)).rejects.toMatchObject({ status: 403, response: expect.objectContaining({ code: 'DELEGATION_DENIED', reason }) });
      expect(emf.of('DelegationDenied')).toEqual([expect.objectContaining({ Service: 'identity', reason, DelegationDenied: 1 })]);
    } finally {
      emf.restore();
    }
  });

  it('a legitimate Principal → Teacher assignment still succeeds', async () => {
    const r = await world();
    await expect(r.assignRole('new-teacher', { schoolId: SCHOOL, role: 'Teacher' } as never, as('principal-a'))).resolves.toMatchObject({ role: 'Teacher' });
    await expect(r.deactivateRole('teacher-1', SCHOOL, { reason: 'x' } as never, as('principal-a'))).resolves.toBeUndefined();
  });

  it('TenantAdmin is not bound (reactivation, overrides, Principals)', async () => {
    const r = await world();
    await expect(r.assignRole('teacher-old', { schoolId: SCHOOL, role: 'Teacher' } as never, admin)).resolves.toBeDefined();
    await expect(r.deactivateRole('principal-b', SCHOOL, { reason: 'x' } as never, admin)).resolves.toBeUndefined();
  });

  it('a Principal changing a role keeps the overrides the admin set', async () => {
    const r = await world();
    const overrides = [{ resource: 'grades', action: 'view', effect: 'deny' }, { resource: 'students', action: 'export', effect: 'allow' }];
    await r.assignRole('teacher-2', { schoolId: SCHOOL, role: 'Teacher', permissionOverrides: overrides } as never, admin);
    await expect(r.changeRole('teacher-2', SCHOOL, { newRole: 'Counselor' } as never, as('principal-a'))).resolves.toMatchObject({
      role: 'Counselor',
      permissionOverrides: overrides,
    });
  });

  it('TenantAdmin replaces or clears overrides with a role change, and keeps them by leaving the list out', async () => {
    const r = await world();
    const deny = [{ resource: 'grades', action: 'view', effect: 'deny' }];
    await r.assignRole('teacher-3', { schoolId: SCHOOL, role: 'Teacher', permissionOverrides: deny } as never, admin);
    await expect(r.changeRole('teacher-3', SCHOOL, { newRole: 'Accountant' } as never, admin)).resolves.toMatchObject({ permissionOverrides: deny });
    await expect(r.changeRole('teacher-3', SCHOOL, { newRole: 'Teacher', permissionOverrides: [] } as never, admin)).resolves.toMatchObject({ permissionOverrides: [] });
  });
});
