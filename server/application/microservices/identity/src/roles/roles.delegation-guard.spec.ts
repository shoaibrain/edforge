/**
 * CORE-3.B04 (SEC-03, POL-11 recommended default): role delegation under flag
 * `delegationGuard`, through identity's real RolesService over the in-memory
 * role table. One row per hole, plus the legitimate Principal → Teacher path.
 */
import { createAccessHarness, SCHOOL, TENANT } from '../../../../test/access-harness';
import { RolesService } from './roles.service';

const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { delegationGuard: mode } });
};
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

/** Each hole: what a non-TenantAdmin caller tries, and the reason enforce gives. */
const HOLES: Array<[string, string, (r: Awaited<ReturnType<typeof world>>) => Promise<unknown>]> = [
  ['a deactivated Principal assigns a role', 'ASSIGNER_NOT_ACTIVE', (r) => r.assignRole('new-1', { schoolId: SCHOOL, role: 'Teacher' } as never, as('principal-gone'))],
  ['an expired Principal assigns a role', 'ASSIGNER_NOT_ACTIVE', (r) => r.assignRole('new-2', { schoolId: SCHOOL, role: 'Teacher' } as never, as('principal-expired'))],
  ['a Principal deactivates their own role', 'SELF_MUTATION', (r) => r.deactivateRole('principal-a', SCHOOL, { reason: 'x' } as never, as('principal-a'))],
  ['a Principal deactivates a peer Principal', 'TARGET_NOT_JUNIOR', (r) => r.deactivateRole('principal-b', SCHOOL, { reason: 'x' } as never, as('principal-a'))],
  ['a Principal changes a peer Principal to Teacher', 'TARGET_NOT_JUNIOR', (r) => r.changeRole('principal-b', SCHOOL, { newRole: 'Teacher' } as never, as('principal-a'))],
  ['a Principal reactivates a deactivated role', 'REACTIVATION_ADMIN_ONLY', (r) => r.assignRole('teacher-old', { schoolId: SCHOOL, role: 'Teacher' } as never, as('principal-a'))],
  [
    'a Principal grants permission overrides',
    'OVERRIDES_ADMIN_ONLY',
    (r) => r.assignRole('new-3', { schoolId: SCHOOL, role: 'Teacher', permissionOverrides: [{ resource: 'billing', action: 'manage', effect: 'allow' }] } as never, as('principal-a')),
  ],
];

let lines: string[];
let write: jest.SpyInstance;
beforeEach(() => {
  lines = [];
  write = jest.spyOn(process.stdout, 'write').mockImplementation(((l: string) => {
    lines.push(String(l));
    return true;
  }) as never);
});
afterEach(() => {
  write.mockRestore();
  withFlag(undefined);
});

describe('delegation guard (CORE-3.B04)', () => {
  it.each(HOLES)('flag off: %s succeeds (today, SEC-03)', async (_n, _reason, attempt) => {
    withFlag('off');
    await expect(attempt(await world())).resolves.not.toThrow();
  });

  it.each(HOLES)('enforce: %s is DELEGATION_DENIED (%s)', async (_n, reason, attempt) => {
    withFlag('enforce');
    await expect(attempt(await world())).rejects.toMatchObject({ status: 403, response: expect.objectContaining({ code: 'DELEGATION_DENIED', reason }) });
  });

  it.each(HOLES)('warn: %s succeeds and records DelegationDenied{%s}', async (_n, reason, attempt) => {
    withFlag('warn');
    await expect(attempt(await world())).resolves.not.toThrow();
    expect(lines.some((l) => l.includes('"DelegationDenied":1') && l.includes(`"Reason":"${reason}"`) && l.includes('"Mode":"warn"'))).toBe(true);
  });

  it('enforce: a legitimate Principal → Teacher assignment still succeeds', async () => {
    withFlag('enforce');
    const r = await world();
    await expect(r.assignRole('new-teacher', { schoolId: SCHOOL, role: 'Teacher' } as never, as('principal-a'))).resolves.toMatchObject({ role: 'Teacher' });
    await expect(r.deactivateRole('teacher-1', SCHOOL, { reason: 'x' } as never, as('principal-a'))).resolves.toBeUndefined();
  });

  it('enforce: TenantAdmin is not bound (reactivation, overrides, Principals)', async () => {
    withFlag('enforce');
    const r = await world();
    await expect(r.assignRole('teacher-old', { schoolId: SCHOOL, role: 'Teacher' } as never, admin)).resolves.toBeDefined();
    await expect(r.deactivateRole('principal-b', SCHOOL, { reason: 'x' } as never, admin)).resolves.toBeUndefined();
  });
});
