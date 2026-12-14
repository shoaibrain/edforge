/**
 * ACAD-10.B02 (#1267) — the six reconciliation checks over stored rows, and
 * the nightly run: tenants from the pool's tenant groups with a METADATA row,
 * EMF totals per check, and the increase count against the previous night.
 * Over DynamoDB Local in academic-reconcile.integration.spec.ts.
 */
jest.mock('@aws-sdk/client-cognito-identity-provider', () => ({
  CognitoIdentityProviderClient: class {},
  ListGroupsCommand: class { constructor(public input: unknown) {} },
}));
jest.mock('@aws-sdk/client-cloudwatch', () => ({
  CloudWatchClient: class {},
  GetMetricDataCommand: class { constructor(public input: unknown) {} },
}));

import { loadTenantRows, RECONCILE_CHECKS, reconcileTenant, type TenantRows } from './academic-reconcile';
import { FAILED_TENANTS_METRIC, FINDINGS_METRIC, INCREASED_METRIC, NAMESPACE, runAcademicReconcile, TIME_RESERVE_MS } from './reconcile-handler';

const S = 'school-1';
const TODAY = '2026-11-20';
const pk = `TENANT#t#SCHOOL#${S}`;
const section = (id: string, extra: Record<string, unknown> = {}) => ({
  entityKey: `SECTION#${S}#${id}`, entityType: 'SECTION', schoolId: S, sectionId: id, courseId: 'c-1', academicYearId: 'y1',
  isActive: true, currentEnrollment: 0, primaryTeacherId: 'tch', ...extra,
});
const member = (sectionId: string, studentId: string, extra: Record<string, unknown> = {}) => ({
  entityKey: `SEC_ENROLL#${S}#${sectionId}#${studentId}`, entityType: 'SEC_ENROLL', schoolId: S, sectionId, studentId, isActive: true, ...extra,
});
const student = (id: string, extra: Record<string, unknown> = {}) => ({
  entityKey: `STUDENT#${id}`, entityType: 'STUDENT', studentId: id, firstName: id, lastName: 'Rai', currentGradeLevel: '5', gsi1pk: pk, ...extra,
});
const enrollment = (studentId: string, extra: Record<string, unknown> = {}) => ({
  entityKey: `ENROLLMENT#${S}#y1#${studentId}`, entityType: 'ENROLLMENT', schoolId: S, academicYearId: 'y1', studentId, status: 'enrolled', ...extra,
});
const grade = (studentId: string, extra: Record<string, unknown> = {}) => ({
  entityKey: `GRADE#${studentId}#c-1#t1`, entityType: 'GRADE', schoolId: S, studentId, courseId: 'c-1', academicYearId: 'y1', sectionId: 'sec-a', ...extra,
});
const rows = (over: Partial<Record<keyof TenantRows, unknown[]>> = {}): TenantRows => ({
  sections: [], courses: [{ entityKey: `COURSE#${S}#c-1`, entityType: 'COURSE', courseId: 'c-1', schoolId: S, gradeLevels: ['5'] }],
  sectionEnrollments: [], students: [], grades: [], enrollments: [], ...over,
} as unknown as TenantRows);
const nonZero = (r: TenantRows) => Object.fromEntries(Object.entries(reconcileTenant(r, TODAY)).filter(([, n]) => n > 0));

describe('reconcileTenant (ACAD-10.B02)', () => {
  it('a consistent tenant has every count at zero', () => {
    expect(nonZero(rows({
      sections: [section('sec-a', { currentEnrollment: 1 })],
      sectionEnrollments: [member('sec-a', 'st-1')],
      students: [student('st-1')],
      grades: [grade('st-1')],
      enrollments: [enrollment('st-1')],
    }))).toEqual({});
  });

  it('(1) a member whose grade is outside the course grades, or who has none, by the 3.B08 rule', () => {
    expect(nonZero(rows({
      sections: [section('sec-a', { currentEnrollment: 3 })],
      sectionEnrollments: [member('sec-a', 'st-1'), member('sec-a', 'st-2'), member('sec-a', 'st-3', { currentGradeLevel: '5' })],
      students: [student('st-1'), student('st-2', { currentGradeLevel: '7' }), student('st-3', { currentGradeLevel: undefined })],
      enrollments: ['st-1', 'st-2', 'st-3'].map((id) => enrollment(id)),
    }))).toEqual({ GRADE_NOT_IN_COURSE: 1 });
  });

  it('(2) grades naming a missing or deleted classroom, or a student never enrolled that year; a student who left is history', () => {
    expect(nonZero(rows({
      sections: [section('sec-a'), section('sec-gone', { isActive: false })],
      grades: [grade('st-1'), grade('st-2', { sectionId: 'sec-gone' }), grade('st-3', { sectionId: 'sec-none' }), grade('st-4')],
      enrollments: [enrollment('st-1', { status: 'withdrawn' }), enrollment('st-2'), enrollment('st-3')],
    }))).toEqual({ GRADE_SECTION_MISSING: 2, GRADE_STUDENT_NOT_ENROLLED: 1 });
  });

  it('(3) an open, active classroom with no teacher of record today; closed or ended ones are not counted', () => {
    expect(nonZero(rows({
      sections: [
        section('none', { primaryTeacherId: undefined }),
        section('co-only', { primaryTeacherId: undefined, staff: [{ staffId: 'x', classroomPosition: 'AssistantTeacher' }] }),
        section('future', { primaryTeacherId: undefined, staff: [{ staffId: 'y', classroomPosition: 'TeacherOfRecord', beginDate: '2026-12-01' }] }),
        section('closed', { primaryTeacherId: undefined, status: 'closed' }),
        section('ended', { primaryTeacherId: undefined, endDate: '2026-06-30' }),
        section('ok', { staff: [{ staffId: 'z', classroomPosition: 'TeacherOfRecord', beginDate: '2026-01-01' }] }),
      ],
    }))).toEqual({ SECTION_NO_TEACHER_OF_RECORD: 3 });
  });

  it('(4) duplicate candidate groups by the 5.B05 rule, per school roster, merged records left out', () => {
    const twin = { firstName: 'Sita', lastName: 'Rai', dateOfBirth: '2015-01-02' };
    expect(nonZero(rows({
      students: [
        student('a', twin), student('b', twin), student('c', { ...twin, mergedIntoStudentId: 'a' }),
        student('d', { ...twin, gsi1pk: 'TENANT#t#SCHOOL#other' }),
      ],
    }))).toEqual({ DUPLICATE_CANDIDATE_GROUPS: 1 });
  });

  it('(5) an association of a test student without the marker counts; a marked one does not', () => {
    expect(nonZero(rows({
      students: [student('st-1', { isTestRecord: true }), student('st-2')],
      enrollments: [enrollment('st-1'), enrollment('st-1', { entityKey: `ENROLLMENT#${S}#y0#st-1`, isTestRecord: true }), enrollment('st-2')],
    }))).toEqual({ TEST_RECORD_IN_REPORTING: 1 });
  });

  it('(6) an active classroom whose counter differs from its active roster', () => {
    expect(nonZero(rows({
      sections: [section('sec-a', { currentEnrollment: 2 }), section('sec-b', { currentEnrollment: 1 })],
      sectionEnrollments: [member('sec-a', 'st-1'), member('sec-a', 'st-2', { isActive: false }), member('sec-b', 'st-1')],
      students: [student('st-1')],
    }))).toEqual({ SECTION_COUNTER_DRIFT: 1 });
  });
});

describe('reconcileTenant attendance markers (#1666)', () => {
  const marker = (sectionId: string, date: string, studentsRecorded: number) => ({ sectionId, date, studentsRecorded });
  const mark = (sectionId: string, date: string, studentId: string) => ({ sectionId, date, studentId });
  const roster = (sectionId: string, ...ids: string[]) => ids.map((id) => member(sectionId, id, { enrolledAt: '2026-01-01T00:00:00Z' }));

  it('a marker that matches its saved marks is not drift', () => {
    expect(nonZero(rows({
      sectionEnrollments: roster('sec-a', 'st-1', 'st-2'),
      attendanceMarkers: [marker('sec-a', '2026-11-19', 2)],
      attendanceMarks: [mark('sec-a', '2026-11-19', 'st-1'), mark('sec-a', '2026-11-19', 'st-2')],
    }))).toEqual({});
  });

  it('counts a marker with a different count, marks with no marker, and a marker with no marks', () => {
    expect(nonZero(rows({
      sectionEnrollments: roster('sec-a', 'st-1', 'st-2', 'st-3').concat(roster('sec-b', 'st-1')),
      attendanceMarkers: [marker('sec-a', '2026-11-19', 3), marker('sec-c', '2026-11-19', 1)],
      attendanceMarks: [mark('sec-a', '2026-11-19', 'st-1'), mark('sec-b', '2026-11-18', 'st-1')],
    }))).toEqual({ ATTENDANCE_MARKER_DRIFT: 3 });
  });

  it('marks of students who were not on the roster that day are not drift, like the marker itself', () => {
    expect(nonZero(rows({
      sectionEnrollments: roster('sec-a', 'st-1').concat([member('sec-a', 'st-2', { enrolledAt: '2026-01-01T00:00:00Z', isActive: false, endDate: '2026-11-10' })]),
      attendanceMarkers: [marker('sec-a', '2026-11-19', 1)],
      attendanceMarks: [mark('sec-a', '2026-11-19', 'st-1'), mark('sec-a', '2026-11-19', 'st-2'), mark('sec-a', '2026-11-19', 'st-9')],
    }))).toEqual({});
  });

  it('is skipped when the run did not load attendance rows', () => {
    expect(nonZero(rows({}))).toEqual({});
  });
});

describe('runAcademicReconcile (ACAD-10.B02)', () => {
  const T1 = '11111111-1111-4111-8111-111111111111';
  const T2 = '22222222-2222-4222-8222-222222222222';
  const at = new Date('2026-11-20T20:00:00.000Z');

  function deps(previous: Record<number, number> = {}, tenants: string[] = [T1], failing: string[] = []) {
    const lines: string[] = [];
    const doc = {
      send: jest.fn(async (cmd: any) => {
        const p = cmd.params ?? cmd.input;
        if (p.Key?.entityKey === 'METADATA') return { Item: tenants.includes(p.Key.tenantId) ? { entityType: 'TENANT' } : undefined };
        if (failing.includes(p.ExpressionAttributeValues[':t'])) throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
        if (p.ExpressionAttributeValues[':p'] === 'SECTION#') return { Items: [section('sec-a', { currentEnrollment: 5 })] };
        return { Items: [] };
      }),
    };
    const cognito = { send: jest.fn().mockResolvedValue({ Groups: [{ GroupName: T1 }, { GroupName: T2 }, { GroupName: 'Admins' }] }) };
    const cloudwatch = {
      send: jest.fn().mockResolvedValue({ MetricDataResults: Object.entries(previous).map(([i, v]) => ({ Id: `c${i}`, Values: [v] })) }),
    };
    return { lines, doc, cognito, cloudwatch, d: { doc, cognito, cloudwatch, env: { TABLE_NAME: 'a', IDENTITY_TABLE_NAME: 'i', USER_POOL_ID: 'p' }, now: () => at, writeLine: (l: string) => lines.push(l) } as any };
  }

  it('reads only tenant groups with a METADATA row, publishes every check and the increase count', async () => {
    const { d, lines, doc } = deps({ [RECONCILE_CHECKS.indexOf('SECTION_COUNTER_DRIFT')]: 0 });
    const run = await runAcademicReconcile(d);
    expect(run.tenants).toBe(1);
    expect(run.totals).toMatchObject({ SECTION_COUNTER_DRIFT: 1, SECTION_NO_TEACHER_OF_RECORD: 0 });
    expect(run.increased).toEqual(['SECTION_COUNTER_DRIFT']);
    const tables = new Set(doc.send.mock.calls.map(([c]: any) => (c.params ?? c.input).TableName));
    expect([...tables].sort()).toEqual(['a', 'i']);
    const emf = lines.map((l) => JSON.parse(l));
    expect(emf).toHaveLength(RECONCILE_CHECKS.length + 2);
    expect(emf[0]._aws.CloudWatchMetrics[0]).toEqual({ Namespace: NAMESPACE, Dimensions: [['Check']], Metrics: [{ Name: FINDINGS_METRIC, Unit: 'Count' }] });
    expect(emf.at(-2)).toMatchObject({ [FAILED_TENANTS_METRIC]: 0 });
    expect(emf.at(-1)).toMatchObject({ [INCREASED_METRIC]: 1 });
    expect(lines.join()).not.toContain(T1);
  });

  it('one tenant\'s failure is counted and the others are still reconciled and published', async () => {
    const logs: string[] = [];
    const { d, lines } = deps({}, [T1, T2], [T1]);
    const run = await runAcademicReconcile({ ...d, log: (l: string) => logs.push(l) });
    expect(run).toMatchObject({ tenants: 2, failedTenants: 1, totals: { SECTION_COUNTER_DRIFT: 1 } });
    const emf = lines.map((l) => JSON.parse(l));
    expect(emf.filter((e) => FAILED_TENANTS_METRIC in e).map((e) => e[FAILED_TENANTS_METRIC])).toEqual([1, 1]);
    expect(emf.filter((e) => e.Check === 'SECTION_COUNTER_DRIFT').map((e) => e[FINDINGS_METRIC])).toEqual([0, 1]);
    expect(logs.join()).toContain('ProvisionedThroughputExceededException');
    expect([...lines, ...logs].join()).not.toMatch(new RegExp(`${T1}|${T2}`));
  });

  it('stops before the time reserve, counts the tenants not reached as failed, and still publishes', async () => {
    const { d, lines } = deps({}, [T1, T2]);
    let left = TIME_RESERVE_MS + 2;
    const run = await runAcademicReconcile({ ...d, remainingMs: () => (left -= 2) });
    expect(run).toMatchObject({ tenants: 2, failedTenants: 1 });
    expect(lines.map((l) => JSON.parse(l)).filter((e) => FAILED_TENANTS_METRIC in e).map((e) => e[FAILED_TENANTS_METRIC])).toEqual([0]);
  });

  it('a run with no tenant still publishes zero counts', async () => {
    const { d, lines } = deps({}, []);
    expect((await runAcademicReconcile(d)).tenants).toBe(0);
    expect(lines.map((l) => JSON.parse(l)).some((e) => e[FAILED_TENANTS_METRIC] === 0)).toBe(true);
  });

  it('a first run (no previous datapoint) or an unchanged count raises nothing', async () => {
    expect((await runAcademicReconcile(deps().d)).increased).toEqual([]);
    expect((await runAcademicReconcile(deps({ [RECONCILE_CHECKS.indexOf('SECTION_COUNTER_DRIFT')]: 1 }).d)).increased).toEqual([]);
  });
});

describe('loadTenantRows (ACAD-10.B02)', () => {
  it('reads one prefix at a time and refuses a tenant past the row cap', async () => {
    let inFlight = 0;
    let most = 0;
    const doc = {
      send: jest.fn(async () => {
        most = Math.max(most, ++inFlight);
        await Promise.resolve();
        inFlight--;
        return { Items: [{}, {}] };
      }),
    };
    await expect(loadTenantRows(doc as never, 'a', 't', 12)).resolves.toMatchObject({ sections: [{}, {}] });
    expect(most).toBe(1);
    await expect(loadTenantRows(doc as never, 'a', 't', 11)).rejects.toMatchObject({ name: 'TenantRowCapError' });
  });
});
