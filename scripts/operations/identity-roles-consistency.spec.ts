import {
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
    const rows = await loadRoleAssignments({ send } as any, { table: 'tbl', region: 'r', tenant: 't', allTenants: false });
    expect(rows.map((r) => r.userId)).toEqual(['a', 'b']);
    expect(send).toHaveBeenCalledTimes(2);
    for (const [cmd] of send.mock.calls) expect(cmd.constructor.name).toBe('QueryCommand');
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({ k: 1 });
  });
});
