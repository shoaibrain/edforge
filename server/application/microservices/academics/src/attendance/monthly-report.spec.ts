/**
 * ACAD-7.B06 (#1250) — `GET /academics/attendance/monthly-report` keeps the
 * IEMIS export's gate (`attendance:export`) over the 14 personas, reads the
 * school-calendar month, scopes rows and fails rather than shortens a month.
 * DynamoDB Local: test/integration/monthly-report.integration.spec.ts.
 */
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { AttendanceController } from './attendance.controller';
import { MonthlyReportService } from './monthly-report.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
type Day = { date: string; isInstructionalDay: boolean };
const calendarOf = (days: Day[]) => ({
  range: jest.fn().mockResolvedValue({
    academicYearId: 'ay', calendarSystem: 'bikram_sambat', schoolWeek: [0, 1, 2, 3, 4, 5],
    startDate: days[0].date, endDate: days[days.length - 1].date, days,
  }),
});
const DAYS: Day[] = [
  { date: '2026-10-17', isInstructionalDay: false }, // Saturday
  { date: '2026-10-18', isInstructionalDay: true },
  { date: '2026-10-19', isInstructionalDay: true },
  { date: '2026-10-20', isInstructionalDay: false }, // holiday
  { date: '2026-10-21', isInstructionalDay: true },
];
const P = '11111111-1111-4111-8111-111111111111';

function make(opts: {
  fail?: string;
  records?: Record<string, Record<string, unknown>[]>;
  sectionRecords?: Record<string, Record<string, unknown>[]>;
  enrollments?: Record<string, unknown>[];
  sections?: Record<string, unknown>[];
  inScope?: (id: string) => boolean;
  archetype?: string;
  students?: Record<string, unknown>[];
  downloads?: Record<string, unknown>[];
} = {}) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async (_c: unknown, index: string, pk: string, sk: string) => {
      if (index === 'GSI1') return { items: sk === 'SECTION#' ? opts.sections ?? [] : opts.enrollments ?? [{ studentId: 's1', gradeLevel: 'NUR', entryDate: '2026-04-14' }] };
      if (opts.fail && pk.endsWith(opts.fail)) throw new Error('throttled');
      const date = pk.slice(-10);
      return { items: (sk === 'SEC_ATTEND#' ? opts.sectionRecords : opts.records)?.[date] ?? [] };
    }),
    batchGetItems: jest.fn().mockResolvedValue(opts.students ?? []),
    putItem: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ items: opts.downloads ?? [] }),
  };
  const reader = { getArchetype: jest.fn().mockResolvedValue(opts.archetype) };
  const scope = {
    resolveScope: jest.fn().mockResolvedValue({}),
    isSectionInScope: () => true,
    filterByStudentScope: (_s: unknown, rows: Array<{ studentId: string }>) => rows.filter((r) => (opts.inScope ?? (() => true))(r.studentId)),
  };
  const calendar = calendarOf(DAYS);
  const identity = { getSchool: jest.fn().mockResolvedValue({ emisSchoolCode: '600123' }), getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  return { svc: new MonthlyReportService(ddb as any, scope as any, calendar as any, reader as any, identity as any), calendar, ddb, identity, reader };
}

describe('MonthlyReportService', () => {
  it('counts the month\'s records of the year, in the caller\'s scope, with the school grade', async () => {
    const { svc, calendar } = make({
      records: { '2026-10-18': [
        { studentId: 's1', status: 'late', academicYearId: 'ay', studentName: 'A' },
        { studentId: 's2', status: 'excused', academicYearId: 'ay' },
        { studentId: 's3', status: 'absent', academicYearId: 'other-year' },
      ] },
      inScope: (id) => id !== 's2',
    });
    const out = await svc.report(SCHOOL, { academicYearId: 'ay', calendarMonth: '2083-07' }, ctx);
    expect(calendar.range).toHaveBeenCalledWith(SCHOOL, { academicYearId: 'ay', calendarMonth: '2083-07' }, ctx);
    expect(out.rows).toEqual([{ studentId: 's1', studentName: 'A', gradeLevel: 'NUR', presentDays: 1, absentDays: 0, excusedDays: 0, totalSchoolDays: 1, schoolDays: 3, reportingId: '',
      halfDays: 0, attendedDays: 1, iemisAttendanceDays: 1, expectedRate: 33.3, markedRate: 100, coveragePct: 33.3 }]);
    expect(out).toMatchObject({ calendarMonth: '2083-07', calendarSystem: 'bikram_sambat', startDate: '2026-10-17', endDate: '2026-10-21', rowCount: 1, schoolDays: 3, throughDate: '2026-10-21' });
  });

  it('a day saved before `halfDay` was recorded is a half day when its classroom marks say so', async () => {
    const { svc } = make({
      records: { '2026-10-18': [{ studentId: 's1', date: '2026-10-18', status: 'present', derivedFrom: 'section_attendance', academicYearId: 'ay' }] },
      sectionRecords: { '2026-10-18': [{ studentId: 's1', date: '2026-10-18', status: 'half_day', sectionId: 'home' }] },
    });
    const out = await svc.report(SCHOOL, { academicYearId: 'ay', calendarMonth: '2083-07' }, ctx);
    expect(out.rows[0]).toMatchObject({ halfDays: 1, attendedDays: 0.5 });
  });

  it('the IEMIS monthly return counts a flagged half day whole, while the school\'s own figures count it half', async () => {
    const day = (date: string) => ({ studentId: 's1', date, status: 'present', halfDay: true, academicYearId: 'ay' });
    const { svc } = make({ records: { '2026-10-18': [day('2026-10-18')], '2026-10-19': [day('2026-10-19')] }, archetype: 'PABSON' });
    const out = await svc.report(SCHOOL, { academicYearId: 'ay', calendarMonth: '2083-07', format: 'auto' }, ctx);
    expect(out.rows[0]).toMatchObject({ halfDays: 2, attendedDays: 1, iemisAttendanceDays: 2 });
    expect(out.file!.content.split('\r\n')[1].split(',')[5]).toBe('2');
    const filed = await svc.iemisExport(SCHOOL, '2026-10', 'ay', ctx);
    expect(filed.rows[0]).toMatchObject({ presentDays: 2, attendedDays: 2 });
    expect(filed.totals.iemisAttendanceDays).toBe(2);
  });

  it('ACAD-7.B02: "through today" is today in the tenant timezone, not the UTC day', async () => {
    jest.useFakeTimers({ now: new Date('2026-10-18T20:30:00.000Z'), doNotFake: ['nextTick', 'setImmediate'] }); // 02:15 on 19 October in Kathmandu
    try {
      const { svc, identity } = make();
      expect(await svc.report(SCHOOL, { academicYearId: 'ay', calendarMonth: '2083-07' }, ctx)).toMatchObject({ throughDate: '2026-10-19', schoolDays: 2 });
      identity.getTenantTimezone.mockResolvedValue(null);
      expect(await svc.report(SCHOOL, { academicYearId: 'ay', calendarMonth: '2083-07' }, ctx)).toMatchObject({ throughDate: '2026-10-18', schoolDays: 1 });
    } finally {
      jest.useRealTimers();
    }
  });

  it('ACAD-7.B02: schoolDays are calendar days from entry to exit; members without records get a row; test records are left out', async () => {
    const { svc } = make({
      enrollments: [
        { studentId: 'joined', entryDate: '2026-10-19', gradeLevel: '1' },
        { studentId: 'left', entryDate: '2026-04-14', exitWithdrawDate: '2026-10-18', gradeLevel: '1' },
        { studentId: 'later', entryDate: '2026-11-01' },
        { studentId: 'test', entryDate: '2026-04-14', isTestRecord: true },
      ],
      records: { '2026-10-19': [{ studentId: 'test', status: 'present', academicYearId: 'ay' }] },
    });
    const out = await svc.report(SCHOOL, { academicYearId: 'ay', calendarMonth: '2083-07' }, ctx);
    expect(Object.fromEntries(out.rows.map((r) => [r.studentId, [r.schoolDays, r.totalSchoolDays]]))).toEqual({ joined: [2, 0], left: [1, 0] });
    expect(out.excludedTestRecords).toBe(1);
  });

  it('ACAD-7.B02: missingClassroomDays are instructional days a meeting classroom with students recorded nobody', async () => {
    const sections = [
      { sectionId: 'home', courseId: 'c1', isActive: true, currentEnrollment: 30, classPeriodId: P, keepsDailyRegister: true },
      { sectionId: 'math', courseId: 'c1', isActive: true, currentEnrollment: 30, meetings: [{ dayOfWeek: 1, classPeriodId: P }] }, // Mondays (2026-10-19)
      { sectionId: 'empty', courseId: 'c1', isActive: true, currentEnrollment: 0, classPeriodId: P },
    ];
    const sectionRecords = { '2026-10-18': [{ sectionId: 'home' }], '2026-10-19': [{ sectionId: 'math' }] };
    const off = await make({ sections, sectionRecords }).svc.report(SCHOOL, { calendarMonth: '2083-07' }, ctx);
    expect(off.missingClassroomDays).toEqual([{ date: '2026-10-19', sectionIds: ['home'] }, { date: '2026-10-21', sectionIds: ['home'] }]);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadRegisterSections: 'on' } });
    const sectionRecords2 = { '2026-10-19': [{ sectionId: 'home' }] };
    const on = await make({ sections, sectionRecords: sectionRecords2 }).svc.report(SCHOOL, { calendarMonth: '2083-07' }, ctx);
    delete process.env.CORE_FLAGS_JSON;
    expect(on.missingClassroomDays).toEqual([{ date: '2026-10-18', sectionIds: ['home'] }, { date: '2026-10-21', sectionIds: ['home'] }]);
  });

  it('#1664: missing days leave out courseless and inactive rows and count a closed classroom only through its last day', async () => {
    const sections = [
      { sectionId: 'closed', courseId: 'c1', isActive: true, status: 'closed', endDate: '2026-10-19', currentEnrollment: 30, classPeriodId: P },
      { sectionId: 'homeroom', isActive: true, currentEnrollment: 30, classPeriodId: P },
      { sectionId: 'inactive', courseId: 'c1', isActive: false, currentEnrollment: 30, classPeriodId: P },
      { sectionId: 'legacy', courseId: 'c1', isActive: 'true', currentEnrollment: 30, classPeriodId: P },
    ];
    const out = await make({ sections, sectionRecords: {} }).svc.report(SCHOOL, { calendarMonth: '2083-07' }, ctx);
    expect(out.missingClassroomDays).toEqual([
      { date: '2026-10-18', sectionIds: ['closed', 'legacy'] },
      { date: '2026-10-19', sectionIds: ['closed', 'legacy'] },
      { date: '2026-10-21', sectionIds: ['legacy'] },
    ]);
  });

  it('ACAD-7.B03: the reporting ID (blank counted) and, for an archetype with a reporting body, its grade beside the school\'s', async () => {
    const enrollments = [
      { studentId: 'a', gradeLevel: 'NUR', entryDate: '2026-04-14' },
      { studentId: 'b', gradeLevel: 'LKG', entryDate: '2026-04-14' },
      { studentId: 'c', gradeLevel: 'Class 4', entryDate: '2026-04-14' },
      { studentId: 'd', gradeLevel: 'Bridge', entryDate: '2026-04-14' },
    ];
    const students = [{ studentId: 'a', emisStudentId: 'E-1' }, { studentId: 'c', emisStudentId: 'E-3' }, { studentId: 'b' }];
    const { svc, ddb } = make({ enrollments, students, archetype: 'PABSON' });
    const out = await svc.report(SCHOOL, { calendarMonth: '2083-07' }, ctx);
    expect(Object.fromEntries(out.rows.map((r) => [r.studentId, [r.gradeLevel, r.reportingGradeLevel, r.reportingId]]))).toEqual({
      a: ['NUR', 'ECD', 'E-1'], b: ['LKG', 'PPC', ''], c: ['Class 4', '4', 'E-3'], d: ['Bridge', '', ''],
    });
    expect(out).toMatchObject({ reportingIdMissingCount: 2, reportingGradeUnmappedCount: 1 });
    expect(ddb.batchGetItems.mock.calls[0][1]).toHaveLength(4);

    const generic = await make({ enrollments, students, archetype: 'GENERIC' }).svc.report(SCHOOL, { calendarMonth: '2026-10' }, ctx);
    expect(generic.rows.every((r) => r.reportingGradeLevel === undefined)).toBe(true);
    expect(generic.reportingGradeUnmappedCount).toBe(0);
  });

  it('ACAD-7.B04: format=auto returns the archetype\'s template; json returns no file', async () => {
    const enrollments = [{ studentId: 'b', gradeLevel: 'LKG', entryDate: '2026-04-14', studentName: 'Sita' }];
    const students = [{ studentId: 'b', emisStudentId: 'E-2' }];
    const pabson = make({ enrollments, students, archetype: 'PABSON' });
    const out = await pabson.svc.report(SCHOOL, { calendarMonth: '2083-07', format: 'auto' }, ctx);
    expect(out.file).toEqual({
      templateId: 'IEMIS_NPL_MONTHLY_ATTENDANCE', fileName: 'attendance-2083-07.csv', contentType: 'text/csv',
      content: 'school_iemis_code,month_bs,student_iemis_id,student_name,grade_level,total_attendance_days,absent_days,school_days\r\n600123,2083-07,E-2,Sita,PPC,0,0,3\r\n',
    });
    expect(pabson.identity.getSchool).toHaveBeenCalledWith(SCHOOL, expect.objectContaining({ tenantId: 't' }));

    const generic = make({ enrollments, students, archetype: 'GENERIC' });
    const g = await generic.svc.report(SCHOOL, { calendarMonth: '2026-10', format: 'auto' }, ctx);
    expect(g.file?.templateId).toBe('GENERIC_MONTHLY_ATTENDANCE');
    expect(g.file?.content.split('\r\n')[1]).toBe('2026-10,b,Sita,LKG,0,0,0,3,0,0,0,0');
    expect(generic.identity.getSchool).not.toHaveBeenCalled();
    expect((await generic.svc.report(SCHOOL, { calendarMonth: '2026-10' }, ctx)).file).toBeUndefined();
  });

  it('ACAD-7.B04: format=auto with an unreadable archetype is a 503 and logs no download; json degrades to the generic shape', async () => {
    const failing = make({ archetype: 'PABSON' });
    failing.reader.getArchetype.mockRejectedValue(new Error('AccessDenied'));
    const err = await failing.svc.report(SCHOOL, { calendarMonth: '2083-07', format: 'auto' }, ctx).catch((e) => e);
    expect([err.getStatus?.(), err.response?.code]).toEqual([503, 'ARCHETYPE_UNAVAILABLE']);
    expect(failing.ddb.putItem).not.toHaveBeenCalled();
    const json = await failing.svc.report(SCHOOL, { calendarMonth: '2083-07' }, ctx);
    expect(json.file).toBeUndefined();
    expect(json.rows.every((r) => r.reportingGradeLevel === undefined)).toBe(true);
  });

  it('ACAD-7.B05: a format=auto download is logged once; a json read is not; a failed log fails the download', async () => {
    const { svc, ddb } = make({ archetype: 'PABSON' });
    await svc.report(SCHOOL, { calendarMonth: '2083-07' }, { ...ctx, username: 'principal-1' });
    expect(ddb.putItem).not.toHaveBeenCalled();
    await svc.report(SCHOOL, { calendarMonth: '2083-07', format: 'auto' }, { ...ctx, username: 'principal-1' });
    expect(ddb.putItem).toHaveBeenCalledTimes(1);
    const [, row, condition] = ddb.putItem.mock.calls[0];
    expect(row).toMatchObject({
      entityType: 'MONTHLY_REPORT_DOWNLOAD', schoolId: SCHOOL, academicYearId: 'ay', calendarMonth: '2083-07',
      templateId: 'IEMIS_NPL_MONTHLY_ATTENDANCE', downloadedBy: 'u', downloadedByName: 'principal-1',
    });
    expect(row.entityKey.startsWith(`MONTHLY_REPORT_DOWNLOAD#${SCHOOL}#ay#`)).toBe(true);
    expect(condition).toBe('attribute_not_exists(entityKey)');
    ddb.putItem.mockRejectedValueOnce(new Error('throttled'));
    await expect(svc.report(SCHOOL, { calendarMonth: '2083-07', format: 'auto' }, ctx)).rejects.toThrow('throttled');
  });

  it('ACAD-7.B05: downloads list newest first with the latest per month', async () => {
    const d = (calendarMonth: string, downloadedAt: string) => ({ downloadId: downloadedAt, calendarMonth, templateId: 'T', downloadedAt, downloadedBy: 'u', entityKey: 'k', tenantId: 't' });
    const { svc } = make({ downloads: [d('2083-06', '2026-10-20T00:00:00Z'), d('2083-07', '2026-11-18T00:00:00Z'), d('2083-06', '2026-10-25T00:00:00Z')] });
    const out = await svc.downloads(SCHOOL, 'ay', ctx);
    expect(out.items.map((i) => i.downloadedAt)).toEqual(['2026-11-18T00:00:00Z', '2026-10-25T00:00:00Z', '2026-10-20T00:00:00Z']);
    expect(out.items[0]).not.toHaveProperty('entityKey');
    expect(Object.fromEntries(Object.entries(out.latestByMonth).map(([m, v]) => [m, v.downloadedAt]))).toEqual({ '2083-07': '2026-11-18T00:00:00Z', '2083-06': '2026-10-25T00:00:00Z' });
    await expect(svc.downloads(SCHOOL, '', ctx)).rejects.toMatchObject({ status: 400 });
  });

  it('an unreadable date is 503 MONTHLY_REPORT_INCOMPLETE, and calendarMonth is required', async () => {
    await expect(make({ fail: '2026-10-18' }).svc.report(SCHOOL, { calendarMonth: '2083-07' }, ctx))
      .rejects.toMatchObject({ status: 503, response: { code: 'MONTHLY_REPORT_INCOMPLETE', meta: { dates: ['2026-10-18'] } } });
    await expect(make().svc.report(SCHOOL, { calendarMonth: '' }, ctx)).rejects.toMatchObject({ status: 400, response: { code: 'INVALID_CALENDAR_MONTH' } });
  });
});

describe('#1675 unified monthly and IEMIS projection', () => {
  const enrollments = [
    { studentId: 'a', gradeLevel: '1', entryDate: '2026-04-14', status: 'enrolled' },
    { studentId: 'left', gradeLevel: '1', entryDate: '2026-04-14', exitWithdrawDate: '2026-10-18', status: 'withdrawn' },
    { studentId: 'canon', gradeLevel: '1', entryDate: '2026-04-14', status: 'enrolled' },
    { studentId: 'wait', gradeLevel: '1', entryDate: '2026-04-14', status: 'pending' },
  ];
  const records = {
    '2026-10-18': [
      { studentId: 'a', status: 'half_day', academicYearId: 'ay' },
      { studentId: 'left', status: 'present', academicYearId: 'ay' },
      { studentId: 'ghost', status: 'present', academicYearId: 'ay' },
      { studentId: 'canon', status: 'present', academicYearId: 'ay' },
    ],
    '2026-10-19': [
      { studentId: 'a', status: 'half_day', academicYearId: 'ay' },
      { studentId: 'left', status: 'present', academicYearId: 'ay' },
      { studentId: 'wait', status: 'present', academicYearId: 'ay' },
    ],
    '2026-10-20': [{ studentId: 'a', status: 'present', academicYearId: 'ay' }],
    '2026-10-21': [{ studentId: 'a', status: 'half_day', academicYearId: 'ay' }],
  };
  const students = [{ studentId: 'canon', isTestRecord: true }];

  it('counts in-span records on school days only, weighs half days, rounds IEMIS half up, and reports every anomaly', async () => {
    const out = await make({ enrollments, records, students }).svc.report(SCHOOL, { academicYearId: 'ay', calendarMonth: '2083-07' }, ctx);
    const rows = Object.fromEntries(out.rows.map((r) => [r.studentId, r]));
    expect(Object.keys(rows).sort()).toEqual(['a', 'left']);
    expect(rows.a).toMatchObject({ schoolDays: 3, totalSchoolDays: 3, presentDays: 3, halfDays: 3, attendedDays: 1.5, iemisAttendanceDays: 2, expectedRate: 50, markedRate: 50, coveragePct: 100 });
    expect(rows.left).toMatchObject({ schoolDays: 1, totalSchoolDays: 1, attendedDays: 1, expectedRate: 100 });
    expect(out.totals).toEqual({ schoolDays: 4, totalSchoolDays: 4, attendedDays: 2.5, iemisAttendanceDays: 3, expectedRate: 62.5, markedRate: 62.5, coveragePct: 100 });
    expect(out.excludedTestRecords).toBe(1);
    expect(out.complete).toBe(false);
    expect(out.anomalies).toMatchObject({ orphanRecords: 1, outOfSpanRecords: 1, offCalendarRecords: 1, pendingStudents: 1, undatedExitStudents: 0 });
    expect(out.anomalies?.items).toEqual(expect.arrayContaining([
      { studentId: 'ghost', kind: 'orphan', dates: ['2026-10-18'] },
      { studentId: 'left', kind: 'out_of_span', dates: ['2026-10-19'] },
      { studentId: 'a', kind: 'off_calendar', dates: ['2026-10-20'] },
      { studentId: 'wait', kind: 'pending', dates: ['2026-10-19'] },
    ]));
  });

  it('the IEMIS export carries the same numbers as the monthly report', async () => {
    const { svc, calendar } = make({ enrollments, records, students });
    const monthly = await svc.report(SCHOOL, { academicYearId: 'ay', calendarMonth: '2083-07' }, ctx);
    const iemis = await svc.iemisExport(SCHOOL, '2026-10', 'ay', ctx);
    expect(calendar.range).toHaveBeenLastCalledWith(SCHOOL, { academicYearId: 'ay', from: '2026-10-01', to: '2026-10-31' }, ctx);
    expect(iemis.rows.map((r) => [r.studentId, r.presentDays, r.schoolDays, r.totalSchoolDays])).toEqual(
      monthly.rows.map((r) => [r.studentId, r.iemisAttendanceDays, r.schoolDays, r.totalSchoolDays]),
    );
    expect(iemis).toMatchObject({ totals: monthly.totals, anomalies: monthly.anomalies, complete: false });
  });

  it('a clean month is complete', async () => {
    const out = await make({ enrollments: enrollments.slice(0, 1), records: { '2026-10-18': [{ studentId: 'a', status: 'present', academicYearId: 'ay' }] } })
      .svc.report(SCHOOL, { academicYearId: 'ay', calendarMonth: '2083-07' }, ctx);
    expect(out).toMatchObject({ complete: true, anomalies: { items: [] } });
  });

  it('an unreadable counting policy is 503, never the platform default', async () => {
    const { svc } = make();
    (svc as any).policyResolver = { resolveEffectivePolicy: jest.fn().mockRejectedValue(new Error('down')) };
    await expect(svc.report(SCHOOL, { calendarMonth: '2083-07' }, ctx)).rejects.toMatchObject({ status: 503, response: { code: 'ATTENDANCE_POLICY_UNAVAILABLE' } });
  });
});

describe('GET /academics/attendance/monthly-report role table', () => {
  afterEach(() => jest.restoreAllMocks());

  it('attendance:export over the 14 personas for the report and its download log, as POST /attendance/iemis-export', async () => {
    const run = (route: 'monthly' | 'iemis') => {
      const h = createAccessHarness({ service: 'academics' });
      const monthly = { report: jest.fn().mockResolvedValue({ rows: [] }), iemisExport: jest.fn().mockResolvedValue({ rows: [] }) };
      const controller = new AttendanceController({} as never, {} as never, {} as never, monthly as never, {} as never);
      return route === 'monthly'
        ? roleTable(h, { controller: AttendanceController, handler: AttendanceController.prototype.getMonthlyReport, query: { schoolId: SCHOOL } },
          (tenant, req) => controller.getMonthlyReport(SCHOOL, undefined, '2083-07', tenant as never, req))
        : roleTable(h, { controller: AttendanceController, handler: AttendanceController.prototype.getIemisAttendanceExport, query: { schoolId: SCHOOL } },
          (tenant, req) => controller.getIemisAttendanceExport(SCHOOL, '2026-11', '', tenant as never, req));
    };
    const table = await run('monthly');
    expect(table).toEqual(await run('iemis'));
    const h = createAccessHarness({ service: 'academics' });
    const downloads = new AttendanceController({} as never, {} as never, {} as never, { downloads: jest.fn().mockResolvedValue({ items: [] }) } as never, {} as never);
    expect(await roleTable(h, { controller: AttendanceController, handler: AttendanceController.prototype.getMonthlyReportDownloads, query: { schoolId: SCHOOL } },
      (tenant, req) => downloads.getMonthlyReportDownloads(SCHOOL, 'ay', tenant as never, req))).toEqual(table);
    const controller = new AttendanceController({} as never, {} as never, {} as never, { report: jest.fn() } as never, {} as never);
    const tenant = { userId: 'tenant-admin', tenantId: 't', email: '', globalRole: 'TenantAdmin' };
    await expect(controller.getMonthlyReport(SCHOOL, undefined, '2083-07', tenant as never, { headers: {} } as never, 'IEMIS'))
      .rejects.toMatchObject({ status: 400, response: { code: 'INVALID_REPORT_FORMAT' } });
    expect(table.Teacher).toBe(403);
    expect(table.Principal).toBe('allow');
  });
});
