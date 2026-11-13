/**
 * FIN-1.9 companion check: which Parent/Student assignments still grant
 * billing:create by override. Run via: `npm run test:scripts`
 */
import { parentBillingOverrides, parseArgs, type AssignmentRow } from './identity-parent-billing-overrides';

const row = (over: Partial<AssignmentRow>): AssignmentRow => ({ userId: 'u', schoolId: 's', role: 'Parent', isActive: true, ...over });
const allow = (resource: string, action: string) => ({ resource, action, effect: 'allow' });

describe('parentBillingOverrides', () => {
  it('finds a Parent whose override allows billing:create, exactly or by wildcard', () => {
    const found = parentBillingOverrides([
      row({ userId: 'exact', permissionOverrides: [allow('billing', 'create')] }),
      row({ userId: 'wild', permissionOverrides: [allow('billing', '*')] }),
      row({ userId: 'list', permissionOverrides: [allow('billing', 'view,create')] }),
    ]);
    expect(found.map((r) => r.userId)).toEqual(['exact', 'wild', 'list']);
  });

  it('counts multi-role rows that hold Parent or Student, legacy rows by role', () => {
    const found = parentBillingOverrides([
      row({ userId: 'teacher-parent', role: 'Teacher', roles: ['Parent', 'Teacher'], permissionOverrides: [allow('billing', 'create')] }),
      row({ userId: 'student', role: 'Student', permissionOverrides: [allow('billing', 'create')] }),
    ]);
    expect(found.map((r) => r.userId)).toEqual(['teacher-parent', 'student']);
  });

  it('ignores no override, another permission, a deny, an inactive row and staff roles', () => {
    expect(
      parentBillingOverrides([
        row({ userId: 'none' }),
        row({ userId: 'view', permissionOverrides: [allow('billing', 'view')] }),
        row({ userId: 'denied', permissionOverrides: [allow('billing', 'create'), { resource: 'billing', action: 'create', effect: 'deny' }] }),
        row({ userId: 'inactive', isActive: false, permissionOverrides: [allow('billing', 'create')] }),
        row({ userId: 'staff', role: 'Staff', permissionOverrides: [allow('billing', 'create')] }),
      ]),
    ).toEqual([]);
  });
});

describe('parseArgs', () => {
  it('needs a table, a region and one tenant', () => {
    expect(parseArgs(['--table', 't', '--region', 'r', '--tenant', 'x'])).toEqual({ table: 't', region: 'r', tenant: 'x' });
    expect(() => parseArgs(['--table', 't', '--region', 'r'])).toThrow('--tenant');
  });
});
