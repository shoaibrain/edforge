import { ROLE_SENIORITY, rolesFromGrants, type RoleGrant } from '../common/entities/role-assignment.entity';
import { visibleUsers, type SchoolMember } from '../users/presence';

const grant = (role: RoleGrant['role'], source: RoleGrant['source']): RoleGrant => ({
  role, source, sourceId: `${source}-1`, grantedBy: 'admin-1', grantedAt: '2026-12-23T00:00:00.000Z',
});

describe('TransportCrew beside other roles (#2403)', () => {
  it('a parent who is also a bus aide keeps Parent as the main role, so the family view still resolves', () => {
    expect(rolesFromGrants([grant('TransportCrew', 'staff'), grant('Parent', 'guardian')])).toEqual({
      role: 'Parent', roles: ['Parent', 'TransportCrew'],
    });
    expect(rolesFromGrants([grant('Parent', 'guardian'), grant('TransportCrew', 'admin')])?.role).toBe('Parent');
  });

  it('ranks below every other role, and a bus aide alone has TransportCrew as the main role', () => {
    for (const [role, rank] of Object.entries(ROLE_SENIORITY)) {
      if (role !== 'TransportCrew') expect(rank).toBeGreaterThan(ROLE_SENIORITY.TransportCrew);
    }
    expect(rolesFromGrants([grant('TransportCrew', 'staff')])?.role).toBe('TransportCrew');
    expect(rolesFromGrants([grant('TransportCrew', 'staff'), grant('Teacher', 'staff')])?.role).toBe('Teacher');
  });

  it('a bus aide sees no colleague presence, while colleagues still see the bus aide', () => {
    const members: SchoolMember[] = [
      { userId: 'aide', schoolId: 's1', roles: ['TransportCrew'] },
      { userId: 'aide-parent', schoolId: 's1', roles: ['Parent', 'TransportCrew'] },
      { userId: 'teacher', schoolId: 's1', roles: ['Teacher'] },
    ];
    const at = (roles: string[]) => new Map([['s1', roles]]);
    expect(visibleUsers('aide', at(['TransportCrew']), members, new Set()).size).toBe(0);
    expect(visibleUsers('aide-parent', at(['Parent', 'TransportCrew']), members, new Set()).size).toBe(0);
    expect(visibleUsers('teacher', at(['Teacher']), members, new Set()).get('aide')).toBe('coarse');
  });
});
