import type { SchoolRole } from '@aibrains/shared-types';
import { CHOICES, decide, defaultChoice, type Context, type Person, type Question } from './who-can-do-what';

const ROLES: SchoolRole[] = ['Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Staff', 'Counselor', 'Nurse', 'TransportCrew', 'Student', 'Parent'];
const ROLE_SETS: SchoolRole[][] = Array.from({ length: 1 << ROLES.length }, (_, bits) => ROLES.filter((_r, i) => bits & (1 << i)));
const QUESTIONS = Object.keys(CHOICES) as Question[];
const JOBS = [undefined, 'admin_staff', 'contractor'];

/** Written out by hand, separately from CHOICES: who each choice lets in besides admins. 'office' = Staff whose job is admin_staff. */
const EXPECTED: Record<Question, Record<string, string[]>> = {
  staffSignIns: { adminsOnly: [], principal: ['Principal'] },
  parentSignIns: { adminsOnly: [], principal: ['Principal'], office: ['Principal', 'office'] },
  refunds: { adminsOnly: [], principal: ['Principal'], accountant: ['Principal', 'Accountant'] },
  discounts: { adminsOnly: [], principal: ['Principal'], vicePrincipal: ['Principal', 'VicePrincipal'] },
  fees: { adminsOnly: [], accountant: ['Principal', 'Accountant'], office: ['Principal', 'Accountant', 'office'] },
  results: { adminsOnly: [], principal: ['Principal'], vicePrincipal: ['Principal', 'VicePrincipal'] },
  notices: { adminsOnly: [], vicePrincipal: ['Principal', 'VicePrincipal'], staff: ['Principal', 'VicePrincipal', 'Staff'] },
};

const person = (over: Partial<Person>): Person => ({ isTenantAdmin: false, roles: [], ...over });
/** A sign-in for a role below every staff role that can be asked about, so the choice itself decides. */
const context: Context = { moneyApprovals: false, givingSeniority: 1, ownSeniority: 100 };

const expected = (groups: string[], roles: SchoolRole[], job?: string): boolean =>
  groups.some((g) => (g === 'office' ? roles.includes('Staff') && job === 'admin_staff' : (roles as string[]).includes(g)));

describe('who can do what', () => {
  it('lists the same questions and choices as the table', () => {
    expect(Object.keys(CHOICES).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const q of QUESTIONS) expect(Object.keys(CHOICES[q]).sort()).toEqual(Object.keys(EXPECTED[q]).sort());
  });

  it('defaults to what happens today', () => {
    const today: Record<Question, string[]> = {
      staffSignIns: [],
      parentSignIns: [],
      refunds: ['Principal', 'Accountant'],
      discounts: ['Principal'],
      fees: ['Principal', 'Accountant'],
      results: ['Principal', 'VicePrincipal'],
      notices: ['Principal', 'VicePrincipal', 'Staff'],
    };
    for (const q of QUESTIONS) expect(EXPECTED[q][defaultChoice(q, { moneyApprovals: false })]).toEqual(today[q]);
    expect(EXPECTED.refunds[defaultChoice('refunds', { moneyApprovals: true })]).toEqual(['Principal']);
  });

  describe.each(QUESTIONS)('%s', (question) => {
    const answers: Array<string | undefined> = [undefined, ...Object.keys(EXPECTED[question]), 'nonsense', 'toString'];

    it.each(answers)('answer %s: every set of roles and job', (answer) => {
      const wrong: string[] = [];
      const groups = answer === undefined ? EXPECTED[question][defaultChoice(question, context)] : (Object.prototype.hasOwnProperty.call(EXPECTED[question], answer) ? EXPECTED[question][answer] : []);
      for (const roles of ROLE_SETS) {
        for (const staffJob of JOBS) {
          const got = decide(question, person({ roles, staffJob }), { [question]: answer }, context).allowed;
          if (got !== expected(groups, roles, staffJob)) wrong.push(`${roles.join('+')} ${staffJob}`);
        }
      }
      expect(wrong).toEqual([]);
    });

    it('fixed rules hold over every choice and set of roles', () => {
      const wrong: string[] = [];
      for (const answer of answers) {
        const stored = { [question]: answer };
        for (const roles of ROLE_SETS) {
          const admin = decide(question, person({ roles, isTenantAdmin: true, override: 'deny' }), stored, { ...context, ownRequest: true });
          const viewer = decide(question, person({ roles, isTenantAdmin: true, readOnly: true }), stored, context);
          const familyOnly = roles.every((r) => r === 'Student' || r === 'Parent');
          const family = decide(question, person({ roles, override: 'allow' }), stored, context);
          if (!admin.allowed || viewer.allowed || (familyOnly && family.allowed)) wrong.push(`${answer}: ${roles.join('+')}`);
        }
      }
      expect(wrong).toEqual([]);
    });
  });

  it('nobody but an admin decides their own money request', () => {
    for (const q of ['refunds', 'discounts'] as const) {
      expect(decide(q, person({ roles: ['Principal'], override: 'allow' }), {}, { ...context, ownRequest: true })).toEqual({ allowed: false, reason: 'ownRequest' });
    }
  });

  it('gives a sign-in only for a role below your own', () => {
    for (const q of ['staffSignIns', 'parentSignIns'] as const) {
      const principal = person({ roles: ['Principal'] });
      for (const givingSeniority of [100, 120, undefined]) {
        expect(decide(q, principal, { [q]: 'principal' }, { ...context, givingSeniority }).reason).toBe('roleNotBelowYours');
      }
      expect(decide(q, principal, { [q]: 'principal' }, { ...context, givingSeniority: 60 }).allowed).toBe(true);
    }
  });

  it('a person override beats the school answer, deny and allow', () => {
    expect(decide('results', person({ roles: ['Principal'], override: 'deny' }), {}, context).reason).toBe('personalDeny');
    expect(decide('results', person({ roles: ['Teacher'], override: 'allow' }), { results: 'adminsOnly' }, context).reason).toBe('personalAllow');
  });

  it('says why', () => {
    expect(decide('notices', person({ roles: ['Staff'] }), {}, context)).toEqual({ allowed: true, reason: 'default', choice: 'staff' });
    expect(decide('notices', person({ roles: ['Staff'] }), { notices: 'adminsOnly' }, context)).toEqual({ allowed: false, reason: 'schoolAnswer', choice: 'adminsOnly' });
  });
});
