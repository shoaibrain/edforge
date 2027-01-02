/**
 * AttendanceController.getAttendancePolicy spec (Sprint 2 / S2.T5).
 *
 * GET /academics/attendance/policy resolves a school's policy; with no
 * schoolId (#1628 R4B-12, any-school guard) it returns the tenant default with
 * `schoolId: null`.
 */
import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { AttendanceController } from './attendance.controller';

const tenant = { userId: 'u1', tenantId: 't1', email: 'e', globalRole: 'TenantAdmin', username: 'admin' } as any;
const req = { headers: { authorization: 'Bearer jwt' } } as any;

function makeController() {
  const resolver = { resolveEffectivePolicy: jest.fn<any>() };
  const controller = new AttendanceController({} as any, resolver as any, {} as any, {} as any, {} as any);
  return { controller, resolver };
}

describe('AttendanceController.getAttendancePolicy', () => {
  let h: ReturnType<typeof makeController>;
  beforeEach(() => { h = makeController(); });

  it('without a schoolId, resolves the tenant default (#1628 R4B-12)', async () => {
    h.resolver.resolveEffectivePolicy.mockResolvedValue({ schoolId: null, effectiveMode: 'period' });
    await h.controller.getAttendancePolicy(undefined, tenant, req);
    await h.controller.getAttendancePolicy('', tenant, req);
    expect(h.resolver.resolveEffectivePolicy).toHaveBeenNthCalledWith(1, undefined, expect.objectContaining({ tenantId: 't1' }));
    expect(h.resolver.resolveEffectivePolicy).toHaveBeenNthCalledWith(2, undefined, expect.objectContaining({ tenantId: 't1' }));
  });

  it('delegates to the resolver with the schoolId + request context when present', async () => {
    h.resolver.resolveEffectivePolicy.mockResolvedValue({ schoolId: 'sch-1', effectiveMode: 'period' });

    const r = await h.controller.getAttendancePolicy('sch-1', tenant, req);

    expect(r).toEqual({ schoolId: 'sch-1', effectiveMode: 'period' });
    expect(h.resolver.resolveEffectivePolicy).toHaveBeenCalledWith(
      'sch-1',
      expect.objectContaining({ tenantId: 't1', userId: 'u1' }),
    );
  });
});

describe('direct school-day writes are retired (ATT-S1.04, #1660)', () => {
  const { controller } = makeController();

  it.each(['recordAttendance', 'recordBulkAttendance'] as const)('%s answers 410 and names the section roll call', (handler) => {
    let thrown: any;
    try { (controller[handler] as () => never)(); } catch (e) { thrown = e; }
    expect(thrown?.getStatus()).toBe(410);
    expect(thrown.getResponse()).toEqual(expect.objectContaining({ code: 'ATTENDANCE_DIRECT_WRITE_RETIRED', meta: { use: '/academics/section-attendance' } }));
  });

  it('a school-day edit without a resolution still answers 410', async () => {
    for (const body of [undefined, { status: 'present' }]) {
      await expect(controller.updateAttendance('2026-12-01', 'st', body, tenant, req)).rejects.toMatchObject({ status: 410 });
    }
  });
});

describe('school-level resolution of a direct day (#1660)', () => {
  const SCHOOL = '33333333-3333-3333-3333-333333333333';
  const service = { resolveSchoolDay: jest.fn<any>().mockResolvedValue({ status: 'present' }) };
  const controller = new AttendanceController(service as any, {} as any, {} as any, {} as any, {} as any);

  it('validates the decision (400) and passes a valid one to the service', async () => {
    await expect(controller.updateAttendance('2026-12-01', 'st', { resolution: 'maybe', schoolId: SCHOOL, expectedVersion: 1 }, tenant, req))
      .rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'ATTENDANCE_RESOLUTION_INVALID' }) });
    await controller.updateAttendance('2026-12-01', 'st', { resolution: 'use_sections', schoolId: SCHOOL, expectedVersion: 1 }, tenant, req);
    expect(service.resolveSchoolDay).toHaveBeenCalledWith('2026-12-01', 'st', { resolution: 'use_sections', schoolId: SCHOOL, expectedVersion: 1 }, expect.objectContaining({ tenantId: 't1' }));
  });
});

describe('school-day rows', () => {

  it('only the derivation service writes school-day rows', () => {
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const src = path.join(__dirname, '..');
    const files: string[] = [];
    const walk = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).forEach((d) => {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) files.push(p);
    });
    walk(src);
    const writers = files.filter((f) => fs.readFileSync(f, 'utf8').includes('createSchoolAttendanceEntity(')).map((f) => path.relative(src, f)).sort();
    expect(writers).toEqual(['common/entities/school-attendance.entity.ts', 'common/services/school-attendance-derivation.service.ts']);
  });
});

describe('GET attendance/alerts needs both dates', () => {
  const service = { getAttendanceAlerts: jest.fn<any>() };
  const controller = new AttendanceController(service as any, {} as any, {} as any, {} as any, {} as any);

  it.each([[undefined, '2026-12-01'], ['2026-12-01', undefined], [undefined, undefined]])('startDate=%s endDate=%s answers 400', async (from, to) => {
    await expect(controller.getAttendanceAlerts('sch', 'y', '', from as any, to as any, '', '', tenant, req))
      .rejects.toMatchObject({ status: 400 });
    expect(service.getAttendanceAlerts).not.toHaveBeenCalled();
  });
});

describe('GET attendance passes the student filter on', () => {
  const service = { listAttendance: jest.fn<any>().mockResolvedValue({ items: [], hasMore: false }) };
  const controller = new AttendanceController(service as any, {} as any, {} as any, {} as any, {} as any);

  it.each([['st-1', 'st-1'], ['', undefined], [undefined, undefined]])('studentId=%s', async (sent, passed) => {
    await (controller as any).getAttendanceByDate('sch', '2026-12-01', '', tenant, req, undefined, undefined, undefined, undefined, undefined, undefined, sent);
    expect(service.listAttendance).toHaveBeenLastCalledWith(expect.objectContaining({ schoolId: 'sch', studentId: passed }), expect.anything());
  });
});

describe('AttendanceController.getSchoolCalendar extra parts', () => {
  it('passes the three include values and the parts range to the read', async () => {
    const range = jest.fn<any>().mockResolvedValue({});
    const controller = new AttendanceController({} as any, {} as any, { range } as any, {} as any, {} as any);

    await controller.getSchoolCalendar('s', undefined, undefined, undefined, undefined, tenant, req,
      'calendarDates,approvedLeave,gradingPeriods', undefined, undefined, '2027-01-01', '2027-01-31');

    expect(range).toHaveBeenCalledWith('s', expect.objectContaining({
      includeCalendarDates: true,
      includeApprovedLeave: true,
      includeGradingPeriods: true,
      includeLeave: false,
      partsFrom: '2027-01-01',
      partsTo: '2027-01-31',
    }), expect.objectContaining({ tenantId: 't1' }));
  });
});
