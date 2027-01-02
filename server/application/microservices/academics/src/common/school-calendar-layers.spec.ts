/**
 * R4B-9 — the school calendar's dated layers on the one ranged read: terms,
 * exams (exams:view), fee due dates from the fee schedules (billing:view) and
 * approved staff leave (names for leaders, counts for other staff). A layer
 * the caller may not see is absent; one that could not be read is null.
 */
import { schoolCalendarResponseSchema } from '@aibrains/shared-types';
import { AttendanceController } from '../attendance/attendance.controller';
import { feeDueDates, leaveDays, termFeeDueDates, type FeeScheduleRow } from './school-calendar';
import { SchoolCalendarService } from './services/school-calendar.service';

const SCHOOL = 'sch-1';
const SchoolCalendarResponseSchemaCheck = (out: unknown) => expect(schoolCalendarResponseSchema.safeParse(out).success).toBe(true);
const YEAR = { yearId: 'ay-1', startDate: '2026-04-14', endDate: '2027-04-13', isCurrent: true } as any;
const RANGE = { academicYearId: 'ay-1', from: '2026-11-01', to: '2026-11-30' };
const fee = (extra: Partial<FeeScheduleRow> = {}): FeeScheduleRow => ({
  feeStructureId: 'fs-1', name: 'Tuition', feeType: 'tuition', frequency: 'monthly', effectiveFrom: '2026-04-14',
  dueDateRule: { type: 'fixed_day_of_month', dayOfMonth: 10 }, ...extra,
});

describe('feeDueDates', () => {
  it('a monthly fee is due on its day each month it is in effect', () => {
    expect(feeDueDates(fee(), '2026-10-01', '2026-12-31')).toEqual(['2026-10-10', '2026-11-10', '2026-12-10']);
  });

  it('starts on the first due day on or after effectiveFrom and stops at effectiveTo', () => {
    expect(feeDueDates(fee({ effectiveFrom: '2026-10-11', effectiveTo: '2027-01-09' }), '2026-01-01', '2027-12-31')).toEqual(['2026-11-10', '2026-12-10']);
  });

  it('a quarterly fee every third month, an annual fee once a year, a one-time fee once', () => {
    expect(feeDueDates(fee({ frequency: 'quarterly', effectiveFrom: '2026-04-01' }), '2026-04-01', '2027-03-31')).toEqual(['2026-04-10', '2026-07-10', '2026-10-10', '2027-01-10']);
    expect(feeDueDates(fee({ frequency: 'annual', effectiveFrom: '2026-04-01' }), '2026-01-01', '2028-12-31')).toEqual(['2026-04-10', '2027-04-10', '2028-04-10']);
    expect(feeDueDates(fee({ frequency: 'one_time', effectiveFrom: '2026-04-01' }), '2026-01-01', '2028-12-31')).toEqual(['2026-04-10']);
  });

  it('a per-student rule (on enrollment, days after enrollment) or no rule puts no school-wide date', () => {
    expect(feeDueDates(fee({ dueDateRule: { type: 'on_enrollment' } }), '2026-01-01', '2027-12-31')).toEqual([]);
    expect(feeDueDates(fee({ dueDateRule: { type: 'days_after_enrollment' } }), '2026-01-01', '2027-12-31')).toEqual([]);
    expect(feeDueDates(fee({ dueDateRule: undefined }), '2026-01-01', '2027-12-31')).toEqual([]);
  });

  it('crosses a year end', () => {
    expect(feeDueDates(fee({ effectiveFrom: '2026-12-01' }), '2026-12-01', '2027-02-28')).toEqual(['2026-12-10', '2027-01-10', '2027-02-10']);
  });
});

describe('termFeeDueDates (#1515)', () => {
  const terms = [
    { startDate: '2026-04-14', endDate: '2026-08-15' },
    { startDate: '2026-08-16', endDate: '2026-12-15' },
    { startDate: '2026-12-16', endDate: '2027-04-13' },
  ];
  const termly = (extra: Partial<FeeScheduleRow> = {}) => fee({ frequency: 'term', ...extra });

  it('puts the fee\'s day in the first month of each term, the next month when the term starts after it', () => {
    expect(termFeeDueDates(termly(), terms, '2026-01-01', '2027-12-31')).toEqual(['2026-05-10', '2026-09-10', '2027-01-10']);
    expect(termFeeDueDates(termly({ dueDateRule: { type: 'fixed_day_of_month', dayOfMonth: 20 } }), terms, '2026-01-01', '2027-12-31'))
      .toEqual(['2026-04-20', '2026-08-20', '2026-12-20']);
  });

  it('keeps to the range and the fee\'s dates, and is empty without a fixed day, without terms, or for another frequency', () => {
    expect(termFeeDueDates(termly(), terms, '2026-09-01', '2026-12-31')).toEqual(['2026-09-10']);
    expect(termFeeDueDates(termly({ effectiveFrom: '2026-06-01' }), terms, '2026-01-01', '2027-12-31')).toEqual(['2026-09-10', '2027-01-10']);
    expect(termFeeDueDates(termly({ dueDateRule: { type: 'on_enrollment' } }), terms, '2026-01-01', '2027-12-31')).toEqual([]);
    expect(termFeeDueDates(termly(), [], '2026-01-01', '2027-12-31')).toEqual([]);
    expect(termFeeDueDates(fee(), terms, '2026-01-01', '2027-12-31')).toEqual([]);
  });
});

describe('leaveDays', () => {
  const rows = [
    { staffId: 's1', staffName: 'Bina', startDate: '2026-10-30', endDate: '2026-11-02' },
    { staffId: 's2', staffName: 'Asha', startDate: '2026-11-02', endDate: '2026-11-02' },
  ];

  it('one entry per day inside the range with distinct staff counted; names only when asked', () => {
    expect(leaveDays(rows, '2026-11-01', '2026-11-30', false)).toEqual([{ date: '2026-11-01', count: 1 }, { date: '2026-11-02', count: 2 }]);
    expect(leaveDays(rows, '2026-11-01', '2026-11-30', true)[1]).toEqual({
      date: '2026-11-02', count: 2, staff: [{ staffId: 's2', staffName: 'Asha' }, { staffId: 's1', staffName: 'Bina' }],
    });
  });
});

describe('SchoolCalendarService layers', () => {
  const tenantAdmin = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'TenantAdmin', email: 'e' } as any;
  const user = { ...tenantAdmin, role: 'User' };

  function make(opts: {
    permissions?: Record<string, boolean>;
    role?: { role: string; roles?: readonly string[] } | null | Error;
    exams?: unknown[] | Error;
    fees?: unknown[] | Error;
    leave?: unknown;
    periods?: unknown[] | Error;
  } = {}) {
    const identity = {
      getAcademicYear: jest.fn().mockResolvedValue(YEAR),
      getCurrentAcademicYear: jest.fn().mockResolvedValue(YEAR),
      getSchoolConfiguration: jest.fn().mockResolvedValue({ schoolDays: [1, 2, 3, 4, 5] }),
      listCalendarDates: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      listCalendarBlocks: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      checkPermission: jest.fn(async (_u: string, resource: string, action: string, _schoolId: string) => ({ allowed: !!opts.permissions?.[`${resource}:${action}`] })),
      getUserRole: opts.role instanceof Error ? jest.fn().mockRejectedValue(opts.role) : jest.fn().mockResolvedValue(opts.role ?? null),
      listSchoolLeave: opts.leave instanceof Error ? jest.fn().mockRejectedValue(opts.leave) : jest.fn().mockResolvedValue(opts.leave ?? { rows: [], days: [], truncated: false }),
      getGradingPeriods: opts.periods instanceof Error ? jest.fn().mockRejectedValue(opts.periods) : jest.fn().mockResolvedValue(opts.periods ?? []),
    };
    const send = jest.fn(async (cmd: { params: { TableName: string } }) => {
      const source = cmd.params.TableName === 'edforge-finance-basic' ? opts.fees : opts.exams;
      if (source instanceof Error) throw source;
      return { Items: source ?? [] };
    });
    const ddb = { getClient: jest.fn().mockResolvedValue({ send }), getTableName: () => 'edforge-academics-basic' };
    const reader = { getArchetype: jest.fn().mockResolvedValue('GENERIC') };
    return { svc: new SchoolCalendarService(identity as any, reader as any, ddb as any), identity, send };
  }

  it('fees: a termly fee falls due in its terms; without the terms it shows no dates and the other fees still do', async () => {
    const rows = [fee({ feeStructureId: 'fs-exam', name: 'Exam', frequency: 'term' }), fee()];
    const periods = [{ termId: 'tm2', name: 'Second Terminal', startDate: '2026-08-16', endDate: '2026-12-15', isActive: true }];
    const { svc } = make({ fees: rows, periods, permissions: { 'billing:view': true } });
    const out = await svc.range(SCHOOL, { ...RANGE, from: '2026-09-01', to: '2026-09-30', includeFees: true }, tenantAdmin);
    expect(out.fees?.map((f) => [f.date, f.feeStructureId])).toEqual([['2026-09-10', 'fs-exam'], ['2026-09-10', 'fs-1']]);
    SchoolCalendarResponseSchemaCheck(out);

    const down = make({ fees: rows, periods: new Error('identity down'), permissions: { 'billing:view': true } });
    const partial = await down.svc.range(SCHOOL, { ...RANGE, from: '2026-09-01', to: '2026-09-30', includeFees: true }, tenantAdmin);
    expect(partial.fees?.map((f) => f.feeStructureId)).toEqual(['fs-1']);
  });

  it('adds no layer key and makes no layer read when none is asked for', async () => {
    const { svc, identity, send } = make();
    const out = await svc.range(SCHOOL, RANGE, tenantAdmin);
    for (const key of ['terms', 'exams', 'fees', 'leave']) expect(key in out).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(identity.listSchoolLeave).not.toHaveBeenCalled();
    SchoolCalendarResponseSchemaCheck(out);
  });

  it('exams: the school\'s live exams overlapping the range, read by key prefix and window', async () => {
    const exam = { examId: 'e1', examName: 'Terminal', examType: 'terminal', status: 'scheduled', termId: 'tm1', startDate: '2026-11-20', endDate: '2026-12-02', isActive: true, tenantId: 't' };
    const { svc, send } = make({ exams: [exam] });
    const out = await svc.range(SCHOOL, { ...RANGE, includeExams: true }, tenantAdmin);
    expect(out.exams).toEqual([{ examId: 'e1', examName: 'Terminal', examType: 'terminal', status: 'scheduled', termId: 'tm1', startDate: '2026-11-20', endDate: '2026-12-02' }]);
    expect(send.mock.calls[0][0].params).toMatchObject({
      TableName: 'edforge-academics-basic',
      ExpressionAttributeValues: expect.objectContaining({ ':tenantId': 't', ':skPrefix': `EXAM#${SCHOOL}#`, ':entityType': 'EXAM', ':active': true, ':from': '2026-11-01', ':to': '2026-11-30' }),
    });
    SchoolCalendarResponseSchemaCheck(out);
  });

  it('exams and fees are absent without exams:view / billing:view, and checked per layer', async () => {
    const { svc, identity, send } = make({ permissions: { 'exams:view': false, 'billing:view': false } });
    const out = await svc.range(SCHOOL, { ...RANGE, includeExams: true, includeFees: true }, user);
    expect('exams' in out).toBe(false);
    expect('fees' in out).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(identity.checkPermission.mock.calls.map((c) => `${c[1]}:${c[2]}:${c[3]}`).sort()).toEqual([`billing:view:${SCHOOL}`, `exams:view:${SCHOOL}`]);
  });

  it('fees: due dates from the finance fee structures (main table, school prefix), never invoices', async () => {
    const { svc, send } = make({ permissions: { 'billing:view': true }, fees: [fee(), fee({ feeStructureId: 'fs-2', name: 'Bus', dueDateRule: { type: 'on_enrollment' } })] });
    const out = await svc.range(SCHOOL, { ...RANGE, includeFees: true }, user);
    expect(out.fees).toEqual([{ date: '2026-11-10', feeStructureId: 'fs-1', name: 'Tuition', feeType: 'tuition', frequency: 'monthly' }]);
    expect(send.mock.calls[0][0].params).toMatchObject({
      TableName: 'edforge-finance-basic',
      KeyConditionExpression: 'tenantId = :tenantId AND begins_with(entityKey, :skPrefix)',
      ExpressionAttributeValues: expect.objectContaining({ ':skPrefix': `FEE_STRUCTURE#${SCHOOL}#`, ':entityType': 'FEE_STRUCTURE' }),
    });
    SchoolCalendarResponseSchemaCheck(out);
  });

  it('a layer whose read fails is null, not an empty list, and the rest of the calendar still answers', async () => {
    const { svc } = make({ exams: new Error('throttled'), fees: new Error('AccessDenied'), leave: new Error('identity down'), periods: new Error('identity down') });
    const out = await svc.range(SCHOOL, { ...RANGE, includeExams: true, includeFees: true, includeLeave: true, includeTerms: true }, tenantAdmin);
    expect(out).toMatchObject({ exams: null, fees: null, leave: null, terms: null });
    expect(out.days).toHaveLength(30);
    SchoolCalendarResponseSchemaCheck(out);
  });

  it('leave: TenantAdmin and the school\'s Principal / VicePrincipal get names', async () => {
    const leave = { rows: [{ staffId: 's1', staffName: 'Bina', startDate: '2026-11-03', endDate: '2026-11-04' }], truncated: false };
    for (const [ctx, role] of [[tenantAdmin, null], [user, { role: 'Principal' }], [user, { role: 'Teacher', roles: ['Teacher', 'VicePrincipal'] }]] as const) {
      const { svc, identity } = make({ role, leave });
      const out = await svc.range(SCHOOL, { ...RANGE, includeLeave: true }, ctx);
      expect(identity.listSchoolLeave).toHaveBeenCalledWith(SCHOOL, { from: '2026-11-01', to: '2026-11-30', view: 'names' }, expect.anything());
      expect(out.leave).toEqual([
        { date: '2026-11-03', count: 1, staff: [{ staffId: 's1', staffName: 'Bina' }] },
        { date: '2026-11-04', count: 1, staff: [{ staffId: 's1', staffName: 'Bina' }] },
      ]);
    }
  });

  it('leave: other staff get counts only; a parent, a student or no role gets no layer', async () => {
    const counts = { days: [{ date: '2026-11-03', count: 2 }], truncated: false };
    const teacher = make({ role: { role: 'Teacher' }, leave: counts });
    const out = await teacher.svc.range(SCHOOL, { ...RANGE, includeLeave: true }, user);
    expect(teacher.identity.listSchoolLeave).toHaveBeenCalledWith(SCHOOL, expect.objectContaining({ view: 'counts' }), expect.anything());
    expect(out.leave).toEqual([{ date: '2026-11-03', count: 2 }]);
    expect(JSON.stringify(out.leave)).not.toContain('staff');

    for (const role of [{ role: 'Parent' }, { role: 'Student' }, null]) {
      const m = make({ role });
      const o = await m.svc.range(SCHOOL, { ...RANGE, includeLeave: true }, user);
      expect('leave' in o).toBe(false);
      expect(m.identity.listSchoolLeave).not.toHaveBeenCalled();
    }
  });

  it('leave: a truncated identity read is null (unknown), never a short list', async () => {
    const { svc } = make({ role: { role: 'Principal' }, leave: { rows: [], truncated: true } });
    expect((await svc.range(SCHOOL, { ...RANGE, includeLeave: true }, user)).leave).toBeNull();
  });

  it('terms: the year\'s active terms overlapping the range with their exam windows', async () => {
    const periods = [
      { termId: 'tm1', name: 'Term 1', startDate: '2026-04-14', endDate: '2026-08-15', isActive: true },
      { termId: 'tm2', name: 'Term 2', startDate: '2026-08-16', endDate: '2026-12-15', examStartDate: '2026-12-01', examEndDate: '2026-12-10' },
      { termId: 'tm3', name: 'Old', startDate: '2026-08-16', endDate: '2026-12-15', isActive: false },
    ];
    const { svc } = make({ periods });
    const out = await svc.range(SCHOOL, { ...RANGE, includeTerms: true }, tenantAdmin);
    expect(out.terms).toEqual([{ termId: 'tm2', name: 'Term 2', startDate: '2026-08-16', endDate: '2026-12-15', examStartDate: '2026-12-01', examEndDate: '2026-12-10' }]);
  });
});

describe('GET /academics/attendance/school-calendar layer includes', () => {
  const tenant = { tenantId: 't', userId: 'u', jwtToken: 'j' } as never;
  const req = { headers: {} } as never;

  it('passes each include through as its own flag', async () => {
    const calendar = { range: jest.fn().mockResolvedValue({ days: [] }) };
    const controller = new AttendanceController({} as never, {} as never, calendar as never, {} as never, {} as never);
    await controller.getSchoolCalendar(SCHOOL, undefined, undefined, '2026-11-01', '2026-11-30', tenant, req, 'exams,fees,leave,terms');
    expect(calendar.range.mock.calls[0][1]).toMatchObject({ includeBlocks: false, includeExams: true, includeFees: true, includeLeave: true, includeTerms: true });
  });
});
