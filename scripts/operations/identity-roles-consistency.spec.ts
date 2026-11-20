import {
  collapsedRowToCsv,
  findCollapsedGrants,
  findStaleRoles,
  parseArgs,
  staleRowToCsv,
  loadRoleAssignments,
  type RoleAssignmentRow,
} from './identity-roles-consistency';

const row = (over: Partial<RoleAssignmentRow>): RoleAssignmentRow => ({
  tenantId: 't-1',
  userId: 'u-1',
  schoolId: 's-1',
  role: 'Teacher',
  ...over,
});

describe('identity roles consistency', () => {
  it('flags a row whose roles[] does not contain role', () => {
    const stale = findStaleRoles([
      row({ userId: 'demoted', role: 'Teacher', roles: ['Accountant'] }),
      row({ userId: 'promoted', role: 'Accountant', roles: ['Teacher'], isActive: false }),
    ]);
    expect(stale.map((r) => [r.userId, r.isActive])).toEqual([
      ['demoted', true],
      ['promoted', false],
    ]);
  });

  it('leaves consistent, multi-role and legacy rows alone', () => {
    expect(
      findStaleRoles([
        row({ roles: ['Teacher'] }),
        row({ role: 'Principal', roles: ['Principal', 'Teacher'] }),
        row({ roles: undefined }),
        row({ roles: [] }),
      ]),
    ).toEqual([]);
  });

  it('writes one CSV line per row, roles joined with |', () => {
    const [r] = findStaleRoles([row({ role: 'Teacher', roles: ['Accountant', 'Parent'] })]);
    expect(staleRowToCsv(r)).toBe('t-1,u-1,s-1,Teacher,Accountant|Parent,true');
  });

  it('requires one tenant, or an explicit --all-tenants', () => {
    const base = ['--table', 'tbl', '--region', 'r'];
    expect(() => parseArgs(base)).toThrow('--tenant');
    expect(() => parseArgs([...base, '--tenant', 't', '--all-tenants'])).toThrow('not both');
    expect(parseArgs([...base, '--tenant', 't'])).toMatchObject({ tenant: 't', allTenants: false });
    expect(parseArgs([...base, '--all-tenants'])).toMatchObject({ allTenants: true });
  });

  it('pages through the tenant with read-only queries', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ Items: [row({ userId: 'a' })], LastEvaluatedKey: { k: 1 } })
      .mockResolvedValueOnce({ Items: [row({ userId: 'b' })] });
    const rows = await loadRoleAssignments({ send } as any, { table: 'tbl', region: 'r', tenant: 't', allTenants: false, grants: false });
    expect(rows.map((r) => r.userId)).toEqual(['a', 'b']);
    expect(send).toHaveBeenCalledTimes(2);
    for (const [cmd] of send.mock.calls) expect(cmd.constructor.name).toBe('QueryCommand');
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({ k: 1 });
  });

  describe('--grants (CORE-4.B02)', () => {
    const g = (role: string, source = 'staff') => ({ role, source });

    it('flags an active row whose roles lost a role its grants still hold (a dual write collapsed it)', () => {
      const [r] = findCollapsedGrants([row({ role: 'Teacher', roles: ['Teacher'], isActive: true, grants: [g('Teacher'), g('Parent', 'guardian')] })]);
      expect(r).toMatchObject({ roles: ['Teacher'], grantRoles: ['Parent', 'Teacher'] });
      expect(collapsedRowToCsv(r)).toBe('t-1,u-1,s-1,true,Teacher,Parent|Teacher');
    });

    it('flags an inactive row that still holds grants', () => {
      expect(findCollapsedGrants([row({ isActive: false, grants: [g('Parent', 'guardian')] })])).toHaveLength(1);
    });

    it('leaves rows without grants, consistent rows and emptied inactive rows alone', () => {
      expect(findCollapsedGrants([
        row({ roles: ['Teacher'] }),
        row({ role: 'Teacher', roles: ['Teacher', 'Parent'], isActive: true, grants: [g('Parent', 'guardian'), g('Teacher')] }),
        row({ isActive: false, grants: [] }),
      ])).toEqual([]);
    });

    it('is switched on by --grants', () => {
      const base = ['--table', 'tbl', '--region', 'r', '--tenant', 't'];
      expect(parseArgs(base).grants).toBe(false);
      expect(parseArgs([...base, '--grants']).grants).toBe(true);
    });
  });
});
