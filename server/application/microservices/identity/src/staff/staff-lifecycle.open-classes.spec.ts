import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { leadsOpenSection, sectionLabel } from '../common/services/academics-section-usage-reader.service';
import { LifecycleTable } from './staff-lifecycle-table.fixture';
import { RoleSyncService } from '../roles/role-sync.service';
import { StaffLifecycleService } from './staff-lifecycle.service';

const T = 'tenant-1';
const STAFF = 'staff-1';
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const NOW = new Date('2026-11-17T10:00:00Z');

function setup(led: unknown) {
  const table = new LifecycleTable();
  table.rows.set(`${T}|STAFF#${STAFF}`, {
    tenantId: T, entityKey: `STAFF#${STAFF}`, entityType: 'STAFF', staffId: STAFF, firstName: 'Asha', lastSurname: 'Rai',
    employmentStatus: 'active', status: 'active', schoolAssignments: [], version: 1,
  });
  table.rows.set(`${T}|STAFF#${STAFF}#ASSIGN#as-1`, { tenantId: T, entityKey: `STAFF#${STAFF}#ASSIGN#as-1`, entityType: 'STAFF_ASSIGNMENT', assignmentId: 'as-1', schoolId: 'A', role: 'Teacher', assignmentStatus: 'active' });
  const reader = { openSectionsLedBy: jest.fn().mockResolvedValue(led) };
  const assignments = { endAssignment: jest.fn().mockResolvedValue(undefined) };
  const events = { publish: jest.fn().mockResolvedValue(undefined) };
  const svc = new StaffLifecycleService(table as never, new RoleSyncService(table as never), assignments as never, undefined, events as never, reader as never);
  return { svc, reader, table };
}

const dto = (employmentStatus: string, extra: object = {}) => ({ employmentStatus, effectiveDate: '2026-11-17', ...extra }) as never;

describe('ending employment while teaching open classes (#1736)', () => {
  it('refuses resignation and lists the classes', async () => {
    const { svc, table } = setup([{ sectionId: 's1', name: '5A Maths' }]);
    const err = await svc.execute(STAFF, dto('resigned'), admin, NOW).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'STAFF_LEADS_OPEN_CLASSES', sections: [{ schoolId: 'A', sectionId: 's1', name: '5A Maths' }] });
    expect(table.rows.get(`${T}|STAFF#${STAFF}`)!.employmentStatus).toBe('active');
  });

  it('applies the change when the admin confirms', async () => {
    const { svc } = setup([{ sectionId: 's1', name: '5A Maths' }]);
    const out = await svc.execute(STAFF, dto('resigned', { confirmOpenClasses: true }), admin, NOW);
    expect(out.outcome).toBe('applied');
  });

  it('applies the change when no open class is led', async () => {
    const { svc } = setup([]);
    expect((await svc.execute(STAFF, dto('retired'), admin, NOW)).outcome).toBe('applied');
  });

  it('does not check for a status that keeps the job (leave)', async () => {
    const { svc, reader } = setup([{ sectionId: 's1', name: 'x' }]);
    await svc.execute(STAFF, dto('on_leave'), admin, NOW);
    expect(reader.openSectionsLedBy).not.toHaveBeenCalled();
  });

  it('does not check a scheduled run', async () => {
    const { svc, reader } = setup([{ sectionId: 's1', name: 'x' }]);
    await svc.execute(STAFF, dto('resigned'), admin, NOW, { scheduledRun: true });
    expect(reader.openSectionsLedBy).not.toHaveBeenCalled();
  });

  it('archive with terminate is refused the same way, and confirmOpenClasses lets it through', async () => {
    const { svc } = setup([{ sectionId: 's1', name: '5A Maths' }]);
    await expect(svc.archive(STAFF, admin, { terminateFirst: true }, NOW)).rejects.toMatchObject({ response: { code: 'STAFF_LEADS_OPEN_CLASSES' } });
    const staff = await svc.archive(STAFF, admin, { terminateFirst: true, confirmOpenClasses: true }, NOW);
    expect(staff.archivedAt).toBe(NOW.toISOString());
  });

  it('is 503 when the classes cannot be read to the end', async () => {
    const { svc } = setup(null);
    await expect(svc.execute(STAFF, dto('terminated'), admin, NOW)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('leadsOpenSection', () => {
  it('counts teacher of record only, on open sections', () => {
    const s = { staff: [{ staffId: 'a', classroomPosition: 'TeacherOfRecord' }, { staffId: 'b', classroomPosition: 'AssistantTeacher' }] };
    expect(leadsOpenSection(s, 'a')).toBe(true);
    expect(leadsOpenSection(s, 'b')).toBe(false);
    expect(leadsOpenSection({ ...s, status: 'closed' }, 'a')).toBe(false);
    expect(leadsOpenSection({ ...s, isActive: false }, 'a')).toBe(false);
  });
  it('falls back to the legacy primary teacher', () => {
    expect(leadsOpenSection({ primaryTeacherId: 'a' }, 'a')).toBe(true);
    expect(leadsOpenSection({ primaryTeacherId: 'a' }, 'b')).toBe(false);
  });
  it('labels by name, else number and course', () => {
    expect(sectionLabel({ sectionName: ' 5A ' })).toBe('5A');
    expect(sectionLabel({ sectionNumber: '2', courseName: 'Maths' })).toBe('2 Maths');
  });
});
