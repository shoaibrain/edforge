import { SectionAttendanceController } from './section-attendance.controller';

/** #2498: every register save hands its students to the absence-notice scheduler after the save. */
describe('section attendance saves and the absence notice', () => {
  const tenant = { userId: 'u1', tenantId: 't1' } as never;
  const req = { headers: { authorization: 'Bearer t' } } as never;
  const S = '33333333-0000-4000-8000-000000000001';
  const D = '2026-12-23';
  const setup = () => {
    const service = {
      recordBulkSectionAttendance: jest.fn(async () => ({ success: true, outcomes: [] })),
      recordSectionAttendance: jest.fn(async () => ({ schoolId: S, date: D, studentId: 'a' })),
      updateSectionAttendance: jest.fn(async () => ({ schoolId: S, date: D, studentId: 'b' })),
      recordScans: jest.fn(async () => ({ schoolId: S, results: [
        { mutationId: 'm1', studentId: 'c', marks: [{ sectionId: 'x', result: 'created' }] },
        { mutationId: 'm2', studentId: 'd', marks: [{ sectionId: 'x', result: 'unchanged' }] },
        { mutationId: 'm3', code: 'ATTENDANCE_SCAN_CODE_INVALID', marks: [] },
      ] })),
    };
    const scheduler = { afterSave: jest.fn().mockResolvedValue('queued') };
    return { controller: new SectionAttendanceController(service as never, scheduler as never), scheduler };
  };

  it('bulk, single, correction and scan saves each hand over their students', async () => {
    const { controller, scheduler } = setup();
    await controller.recordBulkSectionAttendance({ schoolId: S, date: D, sectionId: 'x', records: [{ studentId: 'a' }, { studentId: 'b' }] } as never, tenant, req, { status: jest.fn() } as never);
    await controller.recordSectionAttendance({} as never, tenant, req);
    await controller.updateSectionAttendance(D, 'x', 'b', {} as never, S, tenant, req);
    await controller.recordScans({ schoolId: S, scans: [] } as never, tenant, req);
    expect(scheduler.afterSave.mock.calls.map((c) => c[0])).toEqual([
      { schoolId: S, date: D, studentIds: ['a', 'b'] },
      { schoolId: S, date: D, studentIds: ['a'] },
      { schoolId: S, date: D, studentIds: ['b'] },
      { schoolId: S, studentIds: ['c'] },
    ]);
    expect(scheduler.afterSave.mock.calls[0][1]).toMatchObject({ tenantId: 't1', jwtToken: 't' });
  });

  it('works without the scheduler', async () => {
    const out = await new SectionAttendanceController({ recordSectionAttendance: jest.fn(async () => ({ studentId: 'a' })) } as never)
      .recordSectionAttendance({} as never, tenant, req);
    expect(out).toEqual({ studentId: 'a' });
  });
});
