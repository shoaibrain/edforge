import { CHOICES } from '@app/common-utils';
import { resolveRowPermissions } from './roles.service';
import { noticesAllowed, withSchoolAnswers } from './school-answers';
import { DEFAULT_ROLE_PERMISSIONS, type RoleAssignment } from '../common/entities/role-assignment.entity';

type Role = RoleAssignment['role'];
const ROLES = Object.keys(DEFAULT_ROLE_PERMISSIONS) as Role[];
const row = (role: Role, permissionOverrides: RoleAssignment['permissionOverrides'] = []) => ({ role, roles: [role], permissionOverrides });
const can = (r: ReturnType<typeof row>, action: string) => resolveRowPermissions(r).includes(`result-cards:${action}`);

describe('results: the school answer on a role row', () => {
  it.each(ROLES)('no answer leaves %s untouched', (role) => {
    const before = row(role);
    expect(withSchoolAnswers(before, {})).toBe(before);
    expect(withSchoolAnswers(before, { notices: 'adminsOnly' })).toBe(before);
  });

  it.each(ROLES)("answering with today's default changes nothing %s can do", (role) => {
    expect(resolveRowPermissions(withSchoolAnswers(row(role), { results: 'vicePrincipal' }))).toEqual(resolveRowPermissions(row(role)));
  });

  const publishers: Record<keyof typeof CHOICES.results, Role[]> = { adminsOnly: [], principal: ['Principal'], vicePrincipal: ['Principal', 'VicePrincipal'] };

  it.each(Object.entries(publishers))('%s: only these roles publish, and schedule only if they could', (answer, allowed) => {
    for (const role of ROLES) {
      const answered = withSchoolAnswers(row(role), { results: answer });
      expect([role, can(answered, 'publish')]).toEqual([role, allowed.includes(role)]);
      expect([role, can(answered, 'manage')]).toEqual([role, can(row(role), 'manage') && allowed.includes(role)]);
      expect(can(answered, 'view')).toBe(can(row(role), 'view'));
    }
  });

  it('an unreadable answer is admins only', () => {
    expect(can(withSchoolAnswers(row('Principal'), { results: 'everyone' }), 'publish')).toBe(false);
  });

  it("a person's own allow or deny wins", () => {
    const allow = row('VicePrincipal', [{ resource: 'result-cards', action: 'publish', effect: 'allow' }]);
    expect(can(withSchoolAnswers(allow, { results: 'adminsOnly' }), 'publish')).toBe(true);
    const deny = row('Principal', [{ resource: 'result-cards', action: 'publish', effect: 'deny' }]);
    expect(can(withSchoolAnswers(deny, { results: 'principal' }), 'publish')).toBe(false);
  });
});

describe('notices: narrow only', () => {
  const managers: Record<keyof typeof CHOICES.notices, Role[]> = { adminsOnly: [], vicePrincipal: ['Principal', 'VicePrincipal'], staff: ['Principal', 'VicePrincipal', 'Staff'] };

  it.each(ROLES)('no answer leaves %s to the notice board rule', (role) => {
    expect(noticesAllowed(row(role), {})).toEqual({ allowed: true });
  });

  it.each(Object.entries(managers))('%s: only these roles keep managing notices', (answer, allowed) => {
    for (const role of ROLES) expect([role, noticesAllowed(row(role), { notices: answer }).allowed]).toEqual([role, allowed.includes(role)]);
  });
});
