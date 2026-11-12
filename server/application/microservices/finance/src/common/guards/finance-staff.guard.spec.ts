import { ExecutionContext } from '@nestjs/common';
import { accessHarness, OTHER_SCHOOL, SCHOOL, type Principal } from '../../../../../test/finance-access-harness';
import { FinanceStaffGuard, FINANCE_STAFF_ROLES } from './finance-staff.guard';

function contextFor(user: Principal, where: { params?: Record<string, string>; query?: Record<string, string> }) {
  const req = { user, params: where.params ?? {}, query: where.query ?? {}, headers: { authorization: 'Bearer jwt' } };
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

async function outcome(guard: FinanceStaffGuard, ctx: ExecutionContext): Promise<string> {
  try {
    return (await guard.canActivate(ctx)) ? 'allow' : 'deny';
  } catch (error: any) {
    const body = error.getResponse?.();
    return `${error.getStatus?.()} ${body?.code ?? ''}`.trim();
  }
}

describe('FinanceStaffGuard', () => {
  let h: ReturnType<typeof accessHarness>;
  let guard: FinanceStaffGuard;
  const atSchool = { params: { schoolId: SCHOOL } };

  beforeEach(() => {
    h = accessHarness();
    guard = new FinanceStaffGuard(h.identityClient);
  });

  it('the allowlist is Principal, VicePrincipal and Accountant', () => {
    expect([...FINANCE_STAFF_ROLES].sort()).toEqual(['Accountant', 'Principal', 'VicePrincipal']);
  });

  it.each(['Principal', 'VicePrincipal', 'Accountant'] as const)('allows a %s at the school', async (role) => {
    const user = await h.user(`u-${role}`, [role]);
    expect(await outcome(guard, contextFor(user, atSchool))).toBe('allow');
  });

  it.each(['Teacher', 'Staff', 'Counselor', 'Nurse', 'Parent', 'Student'] as const)(
    'refuses a %s with 403 FINANCE_STAFF_REQUIRED',
    async (role) => {
      const user = await h.user(`u-${role}`, [role]);
      expect(await outcome(guard, contextFor(user, atSchool))).toBe('403 FINANCE_STAFF_REQUIRED');
    },
  );

  it('decides on every role at the school: Teacher+Parent is refused, Accountant+Parent allowed', async () => {
    const teacherParent = await h.user('u-tp', ['Parent', 'Teacher']);
    const accountantParent = await h.user('u-ap', ['Parent', 'Accountant']);
    expect(await outcome(guard, contextFor(teacherParent, atSchool))).toBe('403 FINANCE_STAFF_REQUIRED');
    expect(await outcome(guard, contextFor(accountantParent, atSchool))).toBe('allow');
  });

  it('a finance role at another school does not count', async () => {
    const user = await h.user('u-x', [[OTHER_SCHOOL, 'Accountant'], [SCHOOL, 'Parent']]);
    expect(await outcome(guard, contextFor(user, atSchool))).toBe('403 FINANCE_STAFF_REQUIRED');
    expect(await outcome(guard, contextFor(user, { params: { schoolId: OTHER_SCHOOL } }))).toBe('allow');
  });

  it('refuses a user with no role at the school', async () => {
    const user = await h.user('u-none', [[OTHER_SCHOOL, 'Principal']]);
    expect(await outcome(guard, contextFor(user, atSchool))).toBe('403 FINANCE_STAFF_REQUIRED');
  });

  it('refuses an inactive or expired finance role', async () => {
    const inactive = await h.user('u-inactive', ['Accountant']);
    const expired = await h.user('u-expired', ['Accountant']);
    const row = (userId: string) => [...h.table.rows.values()].find((r) => r.userId === userId)!;
    row('u-inactive').isActive = false;
    row('u-expired').expiresAt = '2020-01-01T00:00:00.000Z';
    expect(await outcome(guard, contextFor(inactive, atSchool))).toBe('403 FINANCE_STAFF_REQUIRED');
    expect(await outcome(guard, contextFor(expired, atSchool))).toBe('403 FINANCE_STAFF_REQUIRED');
  });

  it('reads a legacy row with no roles[] as its single role', async () => {
    const user = await h.user('u-legacy', ['Accountant']);
    delete [...h.table.rows.values()].find((r) => r.userId === 'u-legacy')!.roles;
    expect(await outcome(guard, contextFor(user, atSchool))).toBe('allow');
  });

  it('takes the school from ?schoolId= when the route has no :schoolId', async () => {
    const user = await h.user('u-a', ['Accountant']);
    expect(await outcome(guard, contextFor(user, { query: { schoolId: SCHOOL } }))).toBe('allow');
  });

  it('refuses a non-admin when no school is named', async () => {
    const user = await h.user('u-a', ['Accountant']);
    expect(await outcome(guard, contextFor(user, {}))).toBe('403 FINANCE_STAFF_REQUIRED');
  });

  it('allows TenantAdmin without a role lookup, with or without a school', async () => {
    const lookup = jest.spyOn(h.identityClient, 'getSchoolRoles');
    expect(await outcome(guard, contextFor(h.tenantAdmin(), atSchool))).toBe('allow');
    expect(await outcome(guard, contextFor(h.tenantAdmin(), {}))).toBe('allow');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('refuses an unauthenticated request', async () => {
    const ctx = { switchToHttp: () => ({ getRequest: () => ({ params: atSchool.params, headers: {} }) }) } as any;
    expect(await outcome(guard, ctx)).toBe('403');
  });
});
