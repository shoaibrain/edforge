import { StaffReadScopeService } from './staff-read-scope.service';
import { RequestContext } from '../entities/base.entity';

const ctx = (globalRole = 'TenantUser'): RequestContext => ({ userId: 'u-1', tenantId: 't-1', email: 'me@example.com', globalRole, jwtToken: 'jwt' } as RequestContext);

function service(roles: Array<{ schoolId: string; role: string }>) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    query: jest.fn().mockResolvedValue({ items: roles.map((r) => ({ ...r, isActive: true })) }),
  };
  return new StaffReadScopeService(ddb as never);
}

const record = (staffId: string, primarySchoolId: string, extra: Record<string, unknown> = {}) => ({
  staffId, userId: `user-${staffId}`, email: `${staffId}@example.com`, firstName: 'A', lastSurname: 'B', birthDate: '1980-01-01',
  primarySchoolId, schoolAssignments: [], role: 'teacher', employmentStatus: 'active', ...extra,
}) as never;

describe('the staff view keeps to the caller\'s schools', () => {
  it('leaves out staff who share no school with the caller', async () => {
    const got = await service([{ schoolId: 'school-a', role: 'Teacher' }]).view([record('s1', 'school-a'), record('s2', 'school-b')], ctx());
    expect(got.map((r) => r.staffId)).toEqual(['s1']);
  });

  it('keeps someone the caller shares a current second school with', async () => {
    const got = await service([{ schoolId: 'school-a', role: 'Teacher' }])
      .view([record('s2', 'school-b', { schoolAssignments: [{ schoolId: 'school-a' }] })], ctx());
    expect(got.map((r) => r.staffId)).toEqual(['s2']);
  });

  it('a member of staff at two schools sees the staff of both', async () => {
    const got = await service([{ schoolId: 'school-a', role: 'Teacher' }, { schoolId: 'school-b', role: 'Counselor' }])
      .view([record('s1', 'school-a'), record('s2', 'school-b')], ctx());
    expect(got.map((r) => r.staffId)).toEqual(['s1', 's2']);
  });

  it('always shows the person their own record', async () => {
    const got = await service([{ schoolId: 'school-a', role: 'Teacher' }]).view([record('s9', 'school-b', { userId: 'u-1' })], ctx());
    expect(got).toHaveLength(1);
  });

  it('TenantAdmin sees everyone', async () => {
    const got = await service([]).view([record('s1', 'school-a'), record('s2', 'school-b')], ctx('TenantAdmin'));
    expect(got).toHaveLength(2);
  });

  it('a Principal sees their school\'s full record and another shared school\'s staff as the directory', async () => {
    const got = await service([{ schoolId: 'school-a', role: 'Principal' }, { schoolId: 'school-b', role: 'Teacher' }])
      .view([record('s1', 'school-a'), record('s2', 'school-b')], ctx());
    expect(got.map((r) => ('projection' in r ? r.projection : 'full'))).toEqual(['full', 'directory']);
  });
});
