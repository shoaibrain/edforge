import { NotFoundException } from '@nestjs/common';
import { StaffService } from './staff.service';
import { StaffAssignmentController } from './staff.controller';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';

const ctx = { tenantId: 'tenant-a', userId: 'u', jwtToken: 'jwt', globalRole: 'TenantUser' } as any;

const staff = (id: string, school: string) => ({
  tenantId: 'tenant-a', entityKey: `STAFF#${id}`, entityType: 'STAFF', staffId: id, firstName: id, lastSurname: 'X',
  email: `${id}@example.test`, staffUniqueId: id, role: 'teacher', employmentStatus: 'active', primarySchoolId: school, schoolAssignments: [],
});
const key = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64');
const atA = (r: { primarySchoolId?: string }) => r.primarySchoolId === 's-a';

function build() {
  const query = jest.fn();
  const svc = new StaffService({ getClient: jest.fn().mockResolvedValue({}), query, queryGSI: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  return { svc, query };
}

describe('a filtered staff list still fills its page', () => {
  it('reads on past rows the caller may not see until the page is full', async () => {
    const { svc, query } = build();
    query
      .mockResolvedValueOnce({ items: [staff('b1', 's-b'), staff('b2', 's-b')], hasMore: true, lastEvaluatedKey: key({ tenantId: 'tenant-a', entityKey: 'STAFF#b2' }) })
      .mockResolvedValueOnce({ items: [staff('a1', 's-a'), staff('a2', 's-a'), staff('a3', 's-a')], hasMore: false });
    const res = await svc.listStaff(ctx, { limit: 2 } as any, atA);
    expect(res.items.map((s) => s.staffId)).toEqual(['a1', 'a2']);
    expect(res.hasMore).toBe(true);
  });

  it('offers no next page when nothing else is visible', async () => {
    const { svc, query } = build();
    query.mockResolvedValueOnce({ items: [staff('a1', 's-a'), staff('b1', 's-b')], hasMore: false });
    const res = await svc.listStaff(ctx, { limit: 5 } as any, atA);
    expect(res.items.map((s) => s.staffId)).toEqual(['a1']);
    expect(res.hasMore).toBe(false);
  });

  it('search keeps to visible staff and says more only when more are visible', async () => {
    const { svc, query } = build();
    query.mockResolvedValueOnce({ items: [staff('a1', 's-a'), staff('b1', 's-b'), staff('b2', 's-b')], hasMore: false });
    const res = await svc.searchStaff('x', ctx, 1, atA);
    expect(res.items.map((s) => s.staffId)).toEqual(['a1']);
    expect(res.hasMore).toBe(false);
  });
});

describe('a staff member\'s assignments', () => {
  function controller(record: ReturnType<typeof staff>, callerSchools: string[]) {
    const ddb = { getClient: jest.fn().mockResolvedValue({}), query: jest.fn().mockResolvedValue({ items: callerSchools.map((schoolId) => ({ schoolId, role: 'Teacher', isActive: true })) }) };
    const assignments = { listAssignmentsForStaff: jest.fn().mockResolvedValue({ items: [] }), getAssignment: jest.fn().mockResolvedValue({ assignmentId: 'as-1' }) };
    const staffService = { getStaff: jest.fn().mockResolvedValue(record) };
    const c = new StaffAssignmentController(assignments as never, staffService as never, new StaffReadScopeService(ddb as never));
    return { c, assignments };
  }
  const tenant = { userId: 'u', tenantId: 'tenant-a', globalRole: 'TenantUser' } as never;
  const req = { headers: {} } as never;

  it('are not found for a caller who shares no school with them', async () => {
    const { c, assignments } = controller(staff('b1', 's-b'), ['s-a']);
    await expect(c.listAssignments('b1', tenant, req)).rejects.toThrow(NotFoundException);
    await expect(c.getAssignment('b1', 'as-1', tenant, req)).rejects.toThrow(NotFoundException);
    expect(assignments.listAssignmentsForStaff).not.toHaveBeenCalled();
    expect(assignments.getAssignment).not.toHaveBeenCalled();
  });

  it('are read by a caller at the same school, and by one working at both', async () => {
    for (const schools of [['s-b'], ['s-a', 's-b']]) {
      const { c } = controller(staff('b1', 's-b'), schools);
      await expect(c.listAssignments('b1', tenant, req)).resolves.toEqual({ items: [] });
      await expect(c.getAssignment('b1', 'as-1', tenant, req)).resolves.toEqual({ assignmentId: 'as-1' });
    }
  });

  it('TenantAdmin reads them for anyone', async () => {
    const { c } = controller(staff('b1', 's-b'), []);
    await expect(c.listAssignments('b1', { userId: 'admin', tenantId: 'tenant-a', globalRole: 'TenantAdmin' } as never, req)).resolves.toEqual({ items: [] });
  });
});
