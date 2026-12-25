import { listOverrides, type RoleRow } from './identity-list-role-overrides';

const allow = [{ resource: 'billing', action: 'create', effect: 'allow' }];
const row = (userId: string, role: string, extra: Partial<RoleRow> = {}): RoleRow => ({ userId, schoolId: 's1', role, ...extra });

describe('listOverrides', () => {
  it('lists only rows with overrides and marks the ones a Principal wrote', () => {
    const out = listOverrides([
      row('p', 'Principal'),
      row('plain', 'Teacher', { updatedBy: 'p' }),
      row('empty', 'Teacher', { permissionOverrides: [] }),
      row('by-admin', 'Teacher', { permissionOverrides: allow, assignedBy: 'admin' }),
      row('by-principal', 'Teacher', { permissionOverrides: allow, assignedBy: 'p', updatedBy: 'sync' }),
      row('other-school', 'Teacher', { schoolId: 's2', permissionOverrides: allow, assignedBy: 'p' }),
    ]);
    expect(out.map((l) => [l.userId, l.writtenBy])).toEqual([
      ['by-principal', 'principal'],
      ['by-admin', 'other'],
      ['other-school', 'other'],
    ]);
  });
});
