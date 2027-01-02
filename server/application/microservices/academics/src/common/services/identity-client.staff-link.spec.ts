import { IdentityClientService } from './identity-client.service';
import { SCOPE_EMAIL_FALLBACK_METRIC } from '../utils/scope-metrics';
import type { RequestContext } from '@app/http-client';

const ctx: RequestContext = { tenantId: 't1', userId: 'teacher-1', jwtToken: 'jwt', userRole: 'TenantUser', userName: 'teacher' } as any;

type Routes = { role?: string; ownStaffId?: string | null; ownStatus?: number; byEmail?: string | null };

function http(routes: Routes) {
  return {
    get: jest.fn(async (url: string) => {
      if (url.endsWith('/users/teacher-1/roles/school-1')) return { data: { role: routes.role ?? 'Teacher' } };
      if (url.endsWith('/users/teacher-1')) {
        if (routes.ownStatus) throw Object.assign(new Error('identity said no'), { response: { status: routes.ownStatus } });
        return { data: { userId: 'teacher-1', staffId: routes.ownStaffId ?? undefined } };
      }
      if (url.endsWith('/staff/by-email')) {
        if (routes.byEmail === null) throw Object.assign(new Error('not found'), { response: { status: 404 } });
        return { data: { staffId: routes.byEmail } };
      }
      throw new Error(`unexpected ${url}`);
    }),
  } as any;
}

const fallbackLines = (spy: jest.SpyInstance) =>
  spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(SCOPE_EMAIL_FALLBACK_METRIC));

describe('IdentityClientService.getUserRole: Teacher staff link (FIN-H.4)', () => {
  let stdout: jest.SpyInstance;
  beforeEach(() => {
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => stdout.mockRestore());

  it('takes the staffId from the caller\'s own user record and never asks by email', async () => {
    const client = http({ ownStaffId: 'staff-own', byEmail: 'staff-by-email' });
    const svc = new IdentityClientService(client);
    const role = await svc.getUserRole('teacher-1', 'school-1', ctx, 'teacher@school.org', true);
    expect(role).toEqual({ role: 'Teacher', roles: ['Teacher'], staffId: 'staff-own' });
    expect(client.get.mock.calls.some(([u]: [string]) => u.endsWith('/staff/by-email'))).toBe(false);
    expect(fallbackLines(stdout)).toHaveLength(0);
  });

  it('falls back to the email lookup when the user record has no link, and counts it', async () => {
    const svc = new IdentityClientService(http({ ownStaffId: null, byEmail: 'staff-by-email' }));
    const role = await svc.getUserRole('teacher-1', 'school-1', ctx, 'teacher@school.org', true);
    expect(role).toEqual({ role: 'Teacher', roles: ['Teacher'], staffId: 'staff-by-email' });
    const [line] = fallbackLines(stdout);
    expect(JSON.parse(line).Kind).toBe('teacher');
  });

  it('falls back when the own-record lookup fails, still resolves, and counts it as a lookup failure', async () => {
    const svc = new IdentityClientService(http({ ownStatus: 503, byEmail: 'staff-by-email' }));
    const role = await svc.getUserRole('teacher-1', 'school-1', ctx, 'teacher@school.org', true);
    expect(role?.staffId).toBe('staff-by-email');
    expect(JSON.parse(fallbackLines(stdout)[0]).Outcome).toBe('used_after_lookup_failure');
  });

  it('counts a fallback for a user with no link as plain use', async () => {
    const svc = new IdentityClientService(http({ ownStaffId: null, byEmail: 'staff-by-email' }));
    await svc.getUserRole('teacher-1', 'school-1', ctx, 'teacher@school.org', true);
    expect(JSON.parse(fallbackLines(stdout)[0]).Outcome).toBe('used');
  });

  it('SCOPE_EMAIL_FALLBACK=off refuses the fallback, and counts the refusal', async () => {
    process.env.SCOPE_EMAIL_FALLBACK = 'off';
    try {
      const client = http({ ownStaffId: null, byEmail: 'staff-by-email' });
      const role = await new IdentityClientService(client).getUserRole('teacher-1', 'school-1', ctx, 'teacher@school.org', true);
      expect(role?.staffId).toBeUndefined();
      expect(client.get.mock.calls.some(([u]: [string]) => u.endsWith('/staff/by-email'))).toBe(false);
      expect(JSON.parse(fallbackLines(stdout)[0]).Outcome).toBe('refused_disabled');
    } finally {
      delete process.env.SCOPE_EMAIL_FALLBACK;
    }
  });

  it('leaves staffId empty (empty Teacher scope) when neither link exists, and counts nothing', async () => {
    const svc = new IdentityClientService(http({ ownStaffId: null, byEmail: null }));
    const role = await svc.getUserRole('teacher-1', 'school-1', ctx, 'teacher@school.org', true);
    expect(role).toEqual({ role: 'Teacher', roles: ['Teacher'], staffId: undefined });
    expect(fallbackLines(stdout)).toHaveLength(0);
  });

  it('marks an unread link, and caches nothing, when there is no other', async () => {
    const routes: Routes = { ownStatus: 500, byEmail: null };
    const svc = new IdentityClientService(http(routes));
    await expect(svc.getUserRole('teacher-1', 'school-1', ctx, 'teacher@school.org', true)).resolves.toMatchObject({ role: 'Teacher', staffLinkUnread: true });
    delete routes.ownStatus;
    routes.ownStaffId = 'staff-own';
    await expect(svc.getUserRole('teacher-1', 'school-1', ctx, 'teacher@school.org', true)).resolves.toMatchObject({ staffId: 'staff-own' });
  });

  it('refuses the email fallback for an unverified email, and counts the refusal', async () => {
    const client = http({ ownStaffId: null, byEmail: 'staff-by-email' });
    const svc = new IdentityClientService(client);
    const role = await svc.getUserRole('teacher-1', 'school-1', ctx, 'teacher@school.org', false);
    expect(role).toEqual({ role: 'Teacher', roles: ['Teacher'], staffId: undefined });
    expect(client.get.mock.calls.some(([u]: [string]) => u.endsWith('/staff/by-email'))).toBe(false);
    const [line] = fallbackLines(stdout);
    expect(JSON.parse(line)).toMatchObject({ Kind: 'teacher', Outcome: 'refused_unverified' });
  });

  it('treats an unknown verification state as unverified', async () => {
    const svc = new IdentityClientService(http({ ownStaffId: null, byEmail: 'staff-by-email' }));
    const role = await svc.getUserRole('teacher-1', 'school-1', ctx, 'teacher@school.org');
    expect(role?.staffId).toBeUndefined();
  });

  it('does not look up a staff link for non-Teacher roles', async () => {
    const client = http({ role: 'Principal' });
    const svc = new IdentityClientService(client);
    expect(await svc.getUserRole('teacher-1', 'school-1', ctx, 'p@school.org')).toEqual({ role: 'Principal', roles: ['Principal'], staffId: undefined });
    expect(client.get).toHaveBeenCalledTimes(1);
  });
});
