/**
 * CORE-6.B01 (LC-04, LC-06; POL-02) — the staff employment transition table:
 * every from → to pair, and what each allowed transition does under POL-02
 * option A (recommended) and option B.
 */
import { ENDED_EMPLOYMENT, planTransition, TRANSITIONS, type LifecycleInput, type LifecyclePlanResult } from './staff-lifecycle.service';
import type { EmploymentStatus } from '../common/entities/staff.entity';

const STATUSES: EmploymentStatus[] = ['active', 'on_leave', 'suspended', 'terminated', 'resigned', 'retired'];
const base = (from: EmploymentStatus, to: EmploymentStatus, over: Partial<LifecycleInput> = {}): LifecycleInput => ({
  staffId: 'staff-1', from, to, effectiveDate: '2026-11-17', today: '2026-11-17',
  assignments: [
    { schoolId: 'A', role: 'Teacher' },
    { schoolId: 'B', role: 'Counselor', endDate: '2027-06-30' },
    { schoolId: 'C', role: 'Teacher', endDate: '2026-01-31' },
  ],
  account: {
    grants: [
      { schoolId: 'A', role: 'Teacher', source: 'staff' },
      { schoolId: 'B', role: 'Counselor', source: 'legacy' },
      { schoolId: 'A', role: 'Parent', source: 'guardian' },
    ],
  },
  ...over,
});
const planOf = (r: LifecyclePlanResult) => {
  if (r.ok === false) throw new Error(`expected a plan, got ${r.code}`);
  return r.plan;
};
const kinds = (r: LifecyclePlanResult) => planOf(r).effects.map((e) => e.kind);

describe('staff transition table (CORE-6.B01)', () => {
  describe('which transitions are allowed', () => {
    const cases = STATUSES.flatMap((from) => STATUSES.map((to) => [from, to] as const));
    it.each(cases)('%s → %s', (from, to) => {
      const r = planTransition(base(from, to));
      if (from === to) expect(r).toMatchObject({ ok: false, code: 'NO_CHANGE' });
      else if (TRANSITIONS[from].includes(to)) expect(r.ok).toBe(true);
      else expect(r).toMatchObject({ ok: false, code: 'INVALID_TRANSITION', allowed: TRANSITIONS[from] });
    });

    it('ended employment only rehires; nothing goes straight from one ending to another', () => {
      for (const from of ENDED_EMPLOYMENT) expect(TRANSITIONS[from]).toEqual(['active']);
    });
  });

  describe('ending employment, POL-02 option A', () => {
    it.each(['terminated', 'resigned', 'retired'] as const)('active → %s: assignments still open on the date end, staff grants go, Parent stays, sessions end; the login stays while Parent remains', (to) => {
      const r = planTransition(base('active', to));
      expect(planOf(r).effects).toEqual([
        { kind: 'end_assignment', schoolId: 'A', role: 'Teacher', endDate: '2026-11-17' },
        { kind: 'end_assignment', schoolId: 'B', role: 'Counselor', endDate: '2026-11-17' },
        { kind: 'remove_staff_grant', schoolId: 'A', role: 'Teacher' },
        { kind: 'remove_staff_grant', schoolId: 'B', role: 'Counselor' },
        { kind: 'keep_grant', schoolId: 'A', role: 'Parent', source: 'guardian' },
        { kind: 'end_sessions' },
      ]);
    });

    it('with no other grant left the login is disabled too', () => {
      const r = planTransition(base('active', 'terminated', { account: { grants: [{ schoolId: 'A', role: 'Teacher', source: 'staff' }] } }));
      expect(kinds(r)).toEqual(['end_assignment', 'end_assignment', 'remove_staff_grant', 'end_sessions', 'disable_login']);
    });

    it('a TenantAdmin is always demoted', () => {
      const r = planTransition(base('active', 'resigned', { account: { globalRole: 'TenantAdmin', grants: [] } }));
      expect(kinds(r)).toEqual(['end_assignment', 'end_assignment', 'end_sessions', 'disable_login', 'demote_tenant_admin']);
    });

    it('a staff member without a login: assignments only', () => {
      expect(kinds(planTransition(base('active', 'terminated', { account: undefined })))).toEqual(['end_assignment', 'end_assignment']);
    });

    it('ending from on_leave or suspended does the same', () => {
      expect(kinds(planTransition(base('on_leave', 'terminated')))).toEqual(kinds(planTransition(base('active', 'terminated'))));
      expect(kinds(planTransition(base('suspended', 'retired')))).toEqual(kinds(planTransition(base('active', 'retired'))));
    });
  });

  describe('POL-02 option B', () => {
    it('ending employment disables the login even when Parent remains', () => {
      const r = planTransition(base('active', 'terminated', { option: 'B' }));
      expect(kinds(r)).toEqual(['end_assignment', 'end_assignment', 'remove_staff_grant', 'remove_staff_grant', 'keep_grant', 'end_sessions', 'disable_login']);
    });

    it('suspension, leave and rehire are as under A', () => {
      for (const [from, to] of [['active', 'suspended'], ['active', 'on_leave'], ['terminated', 'active']] as const) {
        expect(kinds(planTransition(base(from, to, { option: 'B' })))).toEqual(kinds(planTransition(base(from, to))));
      }
    });
  });

  describe('suspension, leave and return', () => {
    it('suspended: sessions end and the login is disabled; grants and assignments stay', () => {
      expect(kinds(planTransition(base('active', 'suspended')))).toEqual(['end_sessions', 'disable_login']);
    });

    it('on_leave changes no access', () => {
      expect(kinds(planTransition(base('active', 'on_leave')))).toEqual([]);
      expect(kinds(planTransition(base('on_leave', 'active')))).toEqual([]);
    });

    it('back from suspended re-enables the login', () => {
      expect(kinds(planTransition(base('suspended', 'active')))).toEqual(['enable_login']);
    });

    it('rehire clears the termination and re-enables the login; it restores no grant or assignment', () => {
      expect(kinds(planTransition(base('terminated', 'active')))).toEqual(['clear_termination', 'enable_login']);
      expect(kinds(planTransition(base('retired', 'active', { account: undefined })))).toEqual(['clear_termination']);
    });
  });

  describe('dates and the lifecycleRevoke flag', () => {
    it('an effective date after today is scheduled; today or earlier is not', () => {
      expect(planTransition(base('active', 'terminated', { effectiveDate: '2026-12-01' }))).toMatchObject({ ok: true, plan: { scheduled: true } });
      expect(planTransition(base('active', 'terminated', { effectiveDate: '2026-11-01' }))).toMatchObject({ ok: true, plan: { scheduled: false } });
    });

    it('a future effective date keeps an assignment that ends before it out of the plan', () => {
      const r = planTransition(base('active', 'terminated', { effectiveDate: '2027-12-31' }));
      expect(planOf(r).effects.filter((e) => e.kind === 'end_assignment').map((e) => (e as { schoolId: string }).schoolId)).toEqual(['A']);
    });

    it('with account effects deferred they are listed as deferred; assignment and grant effects are not', () => {
      const r = planTransition(base('active', 'terminated', { deferAccountEffects: true, account: { globalRole: 'TenantAdmin', grants: [] } }));
      expect(planOf(r).effects.filter((e) => 'deferred' in e)).toEqual([
        { kind: 'end_sessions', deferred: true },
        { kind: 'disable_login', deferred: true },
        { kind: 'demote_tenant_admin', deferred: true },
      ]);
      expect(planOf(r).effects.filter((e) => e.kind === 'end_assignment').every((e) => !('deferred' in e))).toBe(true);
    });
  });
});
