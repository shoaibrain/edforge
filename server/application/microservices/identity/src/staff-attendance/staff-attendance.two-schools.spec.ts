/**
 * Leave is filed under a staff member's primary school. Someone who also works
 * at another school must count as on leave there too (#2374, #2429).
 */
import { LeaveService } from '../leave/leave.service';
import { VisitingStaffLeave } from '../leave/visiting-staff-leave';

const ctx = { tenantId: 't', userId: 'u', email: 'a@example.test', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const leave = {
  tenantId: 't', entityType: 'LEAVE', leaveId: 'l1', staffId: 'two-schools', staffName: 'A B', schoolId: 'home',
  startDate: '2026-12-24', endDate: '2026-12-24', durationType: 'full_day', status: 'approved', leaveType: 'sick', totalDays: 1, reason: 'private',
  notes: 'private', coverageNotes: 'private', rejectionReason: 'private', documentUrl: 'private', documentFileName: 'private',
  emergencyContact: { name: 'private', phone: 'private' }, schoolName: 'private', approvedBy: 'private', approvedByName: 'private',
  substituteStaffId: 'private', substituteStaffName: 'private',
};
const assignment = (over: Record<string, unknown> = {}) => ({
  entityType: 'STAFF_ASSIGNMENT', staffId: 'two-schools', schoolId: 'other', isPrimary: false, assignmentStatus: 'active', ...over,
});

function service(assignments: unknown[]) {
  const ddb = {
    getClient: async () => ({}),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => ({ items: sk === 'ASSIGN#' ? assignments : [] })),
    query: jest.fn(async () => ({ items: [leave] })),
  };
  return { ddb, svc: new LeaveService(ddb as never, {} as never, new VisitingStaffLeave(ddb as never)) };
}
const day = { from: '2026-12-24', to: '2026-12-24' };

describe('school leave for staff who work at two schools', () => {
  it('the other school sees only that the person is away, and when', async () => {
    const { items } = await service([assignment()]).svc.listSchoolLeave('other', { ...day, status: 'approved' }, ctx);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ staffId: 'two-schools', startDate: '2026-12-24' });
    expect(items[0]).toMatchObject({ leaveType: 'other', totalDays: 1 });
    expect(JSON.stringify(items[0])).not.toMatch(/private|sick/);
  });

  it.each([
    ['an ended assignment', [assignment({ assignmentStatus: 'ended' })]],
    ['no assignment there', []],
  ])('%s adds nothing', async (_name, assignments) => {
    await expect(service(assignments as unknown[]).svc.listSchoolLeave('other', day, ctx)).resolves.toMatchObject({ items: [] });
  });

  it('a list of waiting requests stays with the school they were filed under', async () => {
    const { svc, ddb } = service([assignment()]);
    await expect(svc.listSchoolLeave('other', { ...day, status: 'pending' }, ctx)).resolves.toMatchObject({ items: [] });
    expect(ddb.query).not.toHaveBeenCalled();
  });
});
