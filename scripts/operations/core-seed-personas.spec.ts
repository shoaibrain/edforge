import { AdminGetUserCommand, AdminSetUserPasswordCommand } from '@aws-sdk/client-cognito-identity-provider';
import {
  PERSONAS,
  Persona,
  SeedState,
  assertDevTenant,
  execute,
  hasRole,
  parseArgs,
  parseSecrets,
  personaEmail,
  planSeed,
  readState,
  roleReport,
  summarize,
  type Args,
  type CognitoLike,
  type Http,
} from './core-seed-personas';

const SCHOOL_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_B = '22222222-2222-4222-8222-222222222222';
const ARGS: Args = {
  schoolA: SCHOOL_A,
  schoolB: SCHOOL_B,
  userPoolId: 'pool',
  grade: '5',
  apply: true,
  confirm: 'Dev Tenant',
  region: 'ap-south-1',
  identityTable: 'edforge-identity-basic',
};
const ALL_SECRETS = Object.fromEntries(PERSONAS.map((p) => [p, `pw-${p}-12345`])) as Record<Persona, string>;

/**
 * An in-memory API with the behaviours the seeder depends on: users found by
 * search, staff/role sync on POST /users with staffRole, parent-accounts that
 * answer an existing email by adding the Parent role, link-guardian setting
 * hasPortalAccess, and a terminated status deactivating every role.
 */
function fakeApi() {
  let n = 0;
  const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const users: Array<{ userId: string; email: string; roles: Array<{ schoolId: string; role: string; isActive: boolean }> }> = [];
  const students: Array<{ studentId: string; schoolId: string; studentNumber: string; guardians: any[] }> = [];
  const staff: Array<{ staffId: string; email: string; userId: string; employmentStatus: string }> = [];
  const calls: Array<{ method: string; path: string; body?: any }> = [];

  const userByEmail = (email: string) => users.find((u) => u.email === email.toLowerCase());
  const createUser = (email: string) => {
    const u = { userId: id(), email: email.toLowerCase(), roles: [] as any[] };
    users.push(u);
    return u;
  };
  const addRole = (u: (typeof users)[number], schoolId: string, role: string) => {
    if (!u.roles.some((r) => r.schoolId === schoolId && r.role === role && r.isActive)) u.roles.push({ schoolId, role, isActive: true });
  };
  const staffToRole: Record<string, string> = { teacher: 'Teacher', principal: 'Principal', vice_principal: 'VicePrincipal' };

  const http: Http = async <T>(method: string, path: string, body?: any) => {
    calls.push({ method, path, body });
    const [p, q = ''] = path.split('?');
    const query = new URLSearchParams(q);
    const res = (status: number, b?: unknown) => ({ status, body: b as T });

    if (method === 'GET' && p === '/users') {
      const term = (query.get('search') ?? '').toLowerCase();
      return res(200, { items: users.filter((u) => u.email.includes(term)).map((u) => ({ userId: u.userId, email: u.email })), hasMore: false });
    }
    let m = p.match(/^\/users\/([^/]+)\/roles$/);
    if (m && method === 'GET') {
      const u = users.find((x) => x.userId === m![1])!;
      return res(200, { userId: u.userId, globalRole: 'TenantUser', schoolRoles: u.roles.map((r) => ({ userId: u.userId, ...r })) });
    }
    if (m && method === 'POST') {
      addRole(users.find((x) => x.userId === m![1])!, body.schoolId, body.role);
      return res(201, {});
    }
    if (method === 'POST' && p === '/users') {
      if (userByEmail(body.email)) return res(409, {});
      const u = createUser(body.email);
      if (body.schoolId && body.staffRole) addRole(u, body.schoolId, staffToRole[body.staffRole]);
      return res(201, { userId: u.userId });
    }
    if (method === 'POST' && p === '/users/parent-accounts') {
      const u = userByEmail(body.email) ?? createUser(body.email);
      addRole(u, body.schoolId, 'Parent');
      return res(201, { userId: u.userId });
    }
    if (method === 'POST' && p === '/users/student-accounts') {
      const u = userByEmail(body.email) ?? createUser(body.email);
      addRole(u, body.schoolId, 'Student');
      return res(201, { userId: u.userId });
    }
    if (method === 'GET' && p === '/academics/students') {
      const term = query.get('search');
      return res(200, { items: students.filter((s) => s.schoolId === query.get('schoolId') && s.studentNumber === term), hasMore: false });
    }
    if (method === 'POST' && p === '/academics/students') {
      const s = { studentId: id(), schoolId: body.schoolId, studentNumber: body.studentNumber, guardians: body.guardians.map((g: any) => ({ ...g, guardianId: id() })) };
      students.push(s);
      return res(201, { studentId: s.studentId });
    }
    m = p.match(/^\/academics\/students\/([^/]+)\/link-guardian$/);
    if (m && method === 'POST') {
      const s = students.find((x) => x.studentId === m![1])!;
      const g = s.guardians.find((x) => x.email === body.guardianEmail);
      if (!g) return res(404, {});
      Object.assign(g, { hasPortalAccess: true, userId: body.userId });
      return res(201, { linked: true });
    }
    m = p.match(/^\/academics\/students\/([^/]+)$/);
    if (m && method === 'GET') {
      const s = students.find((x) => x.studentId === m![1])!;
      return res(200, { studentId: s.studentId, guardians: s.guardians });
    }
    if (method === 'GET' && p === '/staff/by-email') {
      const s = staff.find((x) => x.email === query.get('email'));
      return s ? res(200, s) : res(404, {});
    }
    if (method === 'POST' && p === '/staff/with-user') {
      const u = createUser(body.email);
      addRole(u, body.primarySchoolId, 'Teacher');
      const s = { staffId: id(), email: body.email, userId: u.userId, employmentStatus: 'active' };
      staff.push(s);
      return res(201, { staff: { staffId: s.staffId }, userId: u.userId, userCreated: true });
    }
    m = p.match(/^\/staff\/([^/]+)\/employment-status$/);
    if (m && method === 'PATCH') {
      const s = staff.find((x) => x.staffId === m![1])!;
      s.employmentStatus = body.employmentStatus;
      users.find((u) => u.userId === s.userId)!.roles.forEach((r) => (r.isActive = false));
      return res(200, {});
    }
    return res(599, { unexpected: `${method} ${p}` });
  };

  const confirmed = new Set<string>();
  const cognitoCalls: unknown[] = [];
  const cognito: CognitoLike = {
    send: async (cmd: unknown) => {
      cognitoCalls.push(cmd);
      if (cmd instanceof AdminGetUserCommand) {
        const username = cmd.input.Username!;
        if (!userByEmail(username)) throw Object.assign(new Error('nope'), { name: 'UserNotFoundException' });
        return { UserStatus: confirmed.has(username) ? 'CONFIRMED' : 'FORCE_CHANGE_PASSWORD' };
      }
      if (cmd instanceof AdminSetUserPasswordCommand) {
        confirmed.add(cmd.input.Username!);
        return {};
      }
      throw new Error('unexpected cognito command');
    },
  };
  return { http, cognito, calls, cognitoCalls, users, students, staff };
}

async function seed(api: ReturnType<typeof fakeApi>, secrets: Partial<Record<Persona, string>> = ALL_SECRETS) {
  const state = await readState(api.http, api.cognito, ARGS);
  const actions = planSeed(state, ARGS, secrets);
  const ctx = { state, secrets, today: '2026-11-17' };
  for (const a of actions) await execute(api.http, api.cognito, ARGS, a, ctx);
  return actions;
}

describe('parseArgs', () => {
  const base = ['--school-a', SCHOOL_A, '--school-b', SCHOOL_B, '--user-pool-id', 'pool'];
  it('defaults to a dry run', () => {
    expect(parseArgs(base)).toMatchObject({ apply: false, grade: '5', region: 'ap-south-1' });
  });
  it('requires --confirm with --apply', () => {
    expect(() => parseArgs([...base, '--apply'])).toThrow(/--confirm/);
  });
  it('refuses the same school twice', () => {
    expect(() => parseArgs(['--school-a', SCHOOL_A, '--school-b', SCHOOL_A, '--user-pool-id', 'p'])).toThrow(/different/);
  });
});

describe('assertDevTenant', () => {
  it.each([
    [undefined, /no identity METADATA/],
    [{ name: 'Dev Tenant' }, /no tenantTag/],
    [{ name: 'Dev Tenant', tenantTag: 'production' }, /only internal-dev/],
  ])('refuses %j, in dry run too', (meta, msg) => {
    expect(() => assertDevTenant(meta, { apply: false })).toThrow(msg);
  });
  it('refuses --apply when --confirm does not match the tenant name', () => {
    expect(() => assertDevTenant({ name: 'Dev Tenant', tenantTag: 'internal-dev' }, { apply: true, confirm: 'Other' })).toThrow(/--confirm/);
  });
  it('accepts internal-dev and internal-dev-rehearsal', () => {
    expect(() => assertDevTenant({ name: 'Dev Tenant', tenantTag: 'internal-dev' }, { apply: true, confirm: 'Dev Tenant' })).not.toThrow();
    expect(() => assertDevTenant({ name: 'X', tenantTag: 'internal-dev-rehearsal' }, { apply: false })).not.toThrow();
  });
});

describe('parseSecrets', () => {
  it('reads persona passwords', () => {
    expect(parseSecrets('{"parent":"long-enough-1"}')).toEqual({ parent: 'long-enough-1' });
  });
  it('refuses unknown keys and short values', () => {
    expect(() => parseSecrets('{"parnet":"long-enough-1"}')).toThrow(/unknown persona/);
    expect(() => parseSecrets('{"parent":"short"}')).toThrow(/8\+/);
  });
});

describe('planning and executing against the fake API', () => {
  it('plans the whole seed on an empty tenant, and a dry run writes nothing', async () => {
    const api = fakeApi();
    const state = await readState(api.http, api.cognito, ARGS);
    const actions = planSeed(state, ARGS, ALL_SECRETS);
    expect(summarize(actions)).toEqual({
      CREATE_STUDENT: 2,
      CREATE_USER: 6,
      ASSIGN_ROLE: 1,
      CREATE_STAFF_WITH_USER: 1,
      TERMINATE_STAFF: 1,
      CREATE_PARENT_ACCOUNT: 3,
      LINK_GUARDIAN: 3,
      CREATE_STUDENT_ACCOUNT: 1,
      SET_PASSWORD: PERSONAS.length,
    });
    expect(api.calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
    expect(api.cognitoCalls.some((c) => c instanceof AdminSetUserPasswordCommand)).toBe(false);
  });

  it('creates every persona, and a second run plans nothing', async () => {
    const api = fakeApi();
    await seed(api);
    const writesAfterFirst = api.calls.filter((c) => c.method !== 'GET').length;

    const again = await seed(api);
    expect(again).toEqual([]);
    expect(api.calls.filter((c) => c.method !== 'GET')).toHaveLength(writesAfterFirst);

    const state = await readState(api.http, api.cognito, ARGS);
    for (const p of PERSONAS) expect(state.users[p]?.cognitoStatus).toBe('CONFIRMED');
    expect(hasRole(state.users.parent, SCHOOL_A, 'Parent')).toBe(true);
    expect(hasRole(state.users.parent, SCHOOL_B, 'Parent')).toBe(true);
    expect(hasRole(state.users.accountant, SCHOOL_A, 'Accountant')).toBe(true);
    expect(state.users['no-role']?.schoolRoles).toEqual([]);
    expect(state.terminatedStaff?.employmentStatus).toBe('terminated');
  });

  it('links one guardian per child and leaves the second unlinked', async () => {
    const api = fakeApi();
    await seed(api);
    for (const s of api.students) {
      const linked = s.guardians.filter((g) => g.hasPortalAccess).map((g) => g.email);
      expect(linked).toContain(personaEmail('parent'));
      expect(linked).not.toContain(personaEmail('guardian-unlinked'));
    }
    expect(api.students.map((s) => s.schoolId).sort()).toEqual([SCHOOL_A, SCHOOL_B].sort());
  });

  it('creates no account for the unlinked guardian', async () => {
    const api = fakeApi();
    await seed(api);
    expect(api.users.some((u) => u.email === personaEmail('guardian-unlinked'))).toBe(false);
  });

  it('records what the API kept for the Teacher+Parent persona', async () => {
    const api = fakeApi();
    await seed(api);
    const report = roleReport(await readState(api.http, api.cognito, ARGS), ARGS);
    expect(report['teacher-parent']).toBe('A:Parent+Teacher');
    expect(report.terminated).toBe('no school role');
    expect(report.parent).toBe('A:Parent B:Parent');
  });

  it('skips the password for a persona with no secret, and still converges', async () => {
    const api = fakeApi();
    const partial = { ...ALL_SECRETS } as Partial<Record<Persona, string>>;
    delete partial.teacher;
    await seed(api, partial);
    expect(await seed(api, partial)).toEqual([]);
    const sets = api.cognitoCalls.filter((c): c is AdminSetUserPasswordCommand => c instanceof AdminSetUserPasswordCommand);
    expect(sets.map((c) => c.input.Username)).not.toContain(personaEmail('teacher'));
    expect(sets.every((c) => c.input.Permanent === true)).toBe(true);
  });

  it('repairs a missing staff role without recreating the user', () => {
    const state: SeedState = { users: { principal: { userId: 'u', schoolRoles: [], cognitoStatus: 'CONFIRMED' } }, students: {} };
    const actions = planSeed(state, ARGS, {});
    expect(actions).toContainEqual({ kind: 'ASSIGN_ROLE', persona: 'principal', school: 'A', role: 'Principal' });
    expect(actions).not.toContainEqual(expect.objectContaining({ kind: 'CREATE_USER', persona: 'principal' }));
  });

  it('refuses a terminated-persona staff record that has no login', () => {
    const state: SeedState = { users: {}, students: {}, terminatedStaff: { staffId: 's', employmentStatus: 'active' } };
    expect(() => planSeed(state, ARGS, {})).toThrow(/no login/);
  });

  it('reports a failed write by status and route only', async () => {
    const http: Http = async <T>() => ({ status: 500, body: { message: `boom ${personaEmail('parent')}` } as T });
    const ctx = { state: { users: {}, students: {} } as SeedState, secrets: {}, today: '2026-11-17' };
    await expect(execute(http, fakeApi().cognito, ARGS, { kind: 'CREATE_STUDENT', child: 'A' }, ctx)).rejects.toThrow(
      /^POST \/academics\/students → 500$/,
    );
  });
});

describe('output', () => {
  it('the summary and role report carry no ids or emails', async () => {
    const api = fakeApi();
    const state = await readState(api.http, api.cognito, ARGS);
    const text = JSON.stringify(summarize(planSeed(state, ARGS, ALL_SECRETS)));
    await seed(api);
    const report = JSON.stringify(roleReport(await readState(api.http, api.cognito, ARGS), ARGS));
    for (const out of [text, report]) {
      expect(out).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
      expect(out).not.toMatch(/@/);
    }
  });
});
