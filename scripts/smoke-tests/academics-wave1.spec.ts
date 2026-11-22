import {
  academicYearBody,
  bellScheduleBody,
  bulkGradesBody,
  bulkScoresBody,
  calendarBody,
  calendarMonthOf,
  closeBody,
  courseBody,
  coursesForExamGrades,
  emisSchoolCodeFor,
  examBody,
  examCourseBody,
  expectedCard,
  explicitYearWindow,
  freshYearWindows,
  globalRoleBody,
  gradingPolicyBody,
  importMappingBody,
  isolatedGrade,
  judgeCard,
  localSubjectBody,
  nonOverlappingWindow,
  PABSON_EMIS_SCHOOL_CODE,
  QA_LETTER_GRADES,
  recomputeCoursePerformance,
  samePerformance,
  schoolGrade,
  schoolGradesFor,
  sectionBody,
  sesSimulatorEmail,
  admissionBody,
  transferBody,
  updateAssessmentBody,
  withdrawBody,
} from './lib/academics-contracts';
import {
  Api,
  assertRoleToken,
  assertTestTenant,
  errorCodeOf,
  parseBody,
  Recorder,
  renderChecks,
  sanitizationIssues,
  statusText,
} from './lib/qa-harness';
import {
  admissionSchema,
  createCourseSchema,
  createExamSchema,
  createGradingPolicySchema,
  createSectionSchema,
  bulkExamScoreSchema,
} from '@aibrains/shared-types';
import { dateInYear } from './lib/wave1-run';
import { examCourseFixture } from './lib/exam-fixtures';
import * as fs from 'fs';
import * as path from 'path';

const SCHOOL = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const YEAR = '33333333-3333-4333-8333-333333333333';
const TERM = '44444444-4444-4444-8444-444444444444';
const ID = '55555555-5555-4555-8555-555555555555';
const ID2 = '66666666-6666-4666-8666-666666666666';

const jwt = (claims: Record<string, unknown>) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

describe('Wave 1 QA body builders meet the shared-types contracts', () => {
  it('builds every body through its Zod schema', () => {
    expect(createCourseSchema.safeParse(courseBody({ schoolId: SCHOOL, runId: 'AB12CD', grade: '6' })).success).toBe(true);
    expect(createCourseSchema.parse(courseBody({ schoolId: SCHOOL, runId: 'AB12CD', grade: '6' })).subjectArea).toBe('mathematics');
    expect(createSectionSchema.safeParse(sectionBody({ courseId: ID, schoolId: SCHOOL, academicYearId: YEAR, teacherId: ID2, sectionNumber: 'QAB12CDA' })).success).toBe(true);
    expect(admissionSchema.safeParse(admissionBody({ schoolId: SCHOOL, grade: '6', entryDate: '2026-11-22', runId: 'AB12CD', index: 3, requestId: ID })).success).toBe(true);
    expect(createGradingPolicySchema.safeParse(gradingPolicyBody({ schoolId: SCHOOL, policyName: 'QA', roundingRule: 'up', isDefault: true })).success).toBe(true);
    expect(createExamSchema.safeParse(examBody({ schoolId: SCHOOL, academicYearId: YEAR, termId: TERM, examType: 'unit_test', gradeLevels: ['6'], name: 'W1QA exam', date: '2026-11-22' })).success).toBe(true);
    expect(bulkExamScoreSchema.safeParse(bulkScoresBody(ID, [{ examCourseId: ID, enrollmentId: ID2, rawScore: 89.991 }])).success).toBe(true);
    expect(examCourseBody({ schoolId: SCHOOL, courseId: ID })).toMatchObject({ maxMarks: 100, passingMarks: 40 });
    expect(closeBody('AB12CD')).toMatchObject({ reason: 'other', endRemaining: true });
    expect(withdrawBody('2026-11-22', 'AB12CD')).toMatchObject({ exitWithdrawTypeDescriptor: 'Other' });
    expect(transferBody(OTHER, '2026-11-22', 'AB12CD').newSchoolId).toBe(OTHER);
    expect(importMappingBody('AB12CD').columns).toHaveProperty('firstName');
    expect(localSubjectBody(null, 0)).toEqual({ replacedBy: null, expectedVersion: 0 });
    expect(bulkGradesBody({ schoolId: SCHOOL, sectionId: ID, courseId: ID2, termId: TERM, academicYearId: YEAR, teacherId: ID, assignmentId: 'x', assignmentName: 'X', possiblePoints: 100, marks: [{ studentId: ID, earnedPoints: 90 }] }).grades).toHaveLength(1);
    expect(updateAssessmentBody({ schoolId: SCHOOL, sectionId: ID, courseId: ID2, termId: TERM }, 120).possiblePoints).toBe(120);
    expect(academicYearBody('W1QAAB12CD-1', { startDate: '2031-01-01', endDate: '2031-01-07' }).setAsCurrent).toBe(false);
    expect(calendarBody(YEAR, 'W1QA-1').isDefault).toBe(false);
    expect(bellScheduleBody('W1QA bells', '2026-11-22').classPeriods).toHaveLength(1);
    expect(globalRoleBody('TenantUser')).toEqual({ globalRole: 'TenantUser' });
  });

  it('refuses bodies the current contracts refuse', () => {
    expect(() => examBody({ schoolId: SCHOOL, academicYearId: YEAR, termId: TERM, examType: 'unit_test', gradeLevels: [], name: 'W1QA exam', date: '2026-11-22' })).toThrow(/gradeLevels/);
    expect(() => bulkScoresBody('not-a-uuid', [{ examCourseId: ID, enrollmentId: ID2, rawScore: 1 }])).toThrow();
    expect(() => updateAssessmentBody({ schoolId: SCHOOL, sectionId: ID, courseId: ID2, termId: TERM }, 0)).toThrow();
    expect(createGradingPolicySchema.safeParse({ ...gradingPolicyBody({ schoolId: SCHOOL, policyName: 'QA' }), gpaScale: undefined }).success).toBe(false);
  });
});

describe('fixtures', () => {
  it('an EMIS school code is the 9 digits identity requires of a PABSON school, distinct per call', () => {
    expect(emisSchoolCodeFor(1732262400123)).toBe('962400123');
    expect(emisSchoolCodeFor(7)).toBe('900000007');
    const codes = [emisSchoolCodeFor(), emisSchoolCodeFor(), emisSchoolCodeFor()];
    for (const code of codes) expect(code).toMatch(PABSON_EMIS_SCHOOL_CODE);
    expect(new Set(codes).size).toBe(3);
  });

  it('a year window is the earliest free one, gaps between years included', () => {
    const existing = [{ startDate: '2025-04-14', endDate: '2026-04-13' }, { startDate: '2031-01-01', endDate: '2031-01-07' }];
    expect(nonOverlappingWindow(existing, 7, '2030-01-01')).toEqual({ startDate: '2030-01-01', endDate: '2030-01-07' });
    expect(nonOverlappingWindow([], 7, '2030-01-01')).toEqual({ startDate: '2030-01-01', endDate: '2030-01-07' });
    const packed = [{ startDate: '2030-01-01', endDate: '2030-06-30' }, { startDate: '2030-07-20', endDate: '2034-02-20' }];
    expect(nonOverlappingWindow(packed, 7, '2030-01-01')).toEqual({ startDate: '2030-07-01', endDate: '2030-07-07' });
    expect(nonOverlappingWindow([...packed, { startDate: '2030-07-01', endDate: '2030-07-07' }], 7, '2030-01-01')).toEqual({ startDate: '2030-07-08', endDate: '2030-07-14' });
    expect(() => nonOverlappingWindow([{ startDate: '2030-01-01', endDate: '2034-02-28' }], 7, '2030-01-01')).toThrow(/No free 7-day .*--year-window/);
  });

  it('--year-window is a free range of two YYYY-MM-DD dates, and both fresh years fall inside it', () => {
    const existing = [{ startDate: '2030-01-01', endDate: '2034-02-28' }];
    expect(() => freshYearWindows(existing, '2031-01-01')).toThrow(/--year-window/);
    expect(freshYearWindows(existing, '2031-01-01', '2029-03-01..2029-03-31')).toEqual([
      { startDate: '2029-03-01', endDate: '2029-03-07' }, { startDate: '2029-03-08', endDate: '2029-03-14' },
    ]);
    expect(() => explicitYearWindow('2029-03-01', existing, 14)).toThrow(/<start>\.\.<end>/);
    expect(() => explicitYearWindow('2029-03-31..2029-03-01', existing, 14)).toThrow(/start first/);
    expect(() => explicitYearWindow('2029-03-01..2029-03-10', existing, 14)).toThrow(/at least 14 days/);
    expect(() => explicitYearWindow('2029-12-01..2030-01-31', existing, 14)).toThrow(/overlaps/);
    expect(() => explicitYearWindow('2034-03-01..2034-04-30', [], 14)).toThrow(/must end by/);
  });

  it('a calendar month is the school\'s own: BS for a Bikram Sambat school, AD otherwise', () => {
    expect(calendarMonthOf('2026-11-22', 'bikram_sambat')).toBe('2083-08');
    expect(calendarMonthOf('2026-11-22', 'gregorian')).toBe('2026-11');
  });

  it('a QA user address is a unique SES mailbox simulator address', () => {
    expect(sesSimulatorEmail('user-1732262400123-AB12')).toBe('success+user-1732262400123-ab12@simulator.amazonses.com');
    expect(() => sesSimulatorEmail('')).toThrow();
  });

  it('grade codes are the school\'s own spelling', () => {
    expect(schoolGrade(['PG', 'NUR', 'LKG', '1', '6', '7'])).toBe('1');
    expect(schoolGrade(['6', '7'], '7')).toBe('7');
    expect(() => schoolGrade(['6', '7'], '06')).toThrow(/not one of/);
    expect(schoolGradesFor(['6', '7'], ['06', '07', '08'])).toEqual(['6', '7']);
    expect(isolatedGrade(['LKG', '1', '2', '3'], ['1', undefined, '2'])).toBe('3');
    expect(isolatedGrade(['1'], ['1'])).toBeUndefined();
  });

  it('a date inside the year: today when the year holds it, else its first day', () => {
    expect(dateInYear({ startDate: '2026-04-14', endDate: '2027-04-13' }, '2026-11-22')).toBe('2026-11-22');
    expect(dateInYear({ startDate: '2031-01-01', endDate: '2031-01-07' }, '2026-11-22')).toBe('2031-01-01');
  });
});

describe('the result-card oracle', () => {
  const policy = (roundingRule: 'nearest' | 'up') => ({ letterGrades: QA_LETTER_GRADES, roundingRule });

  it('letters by the best floor reached, after one rounding by the policy rule', () => {
    expect(expectedCard(89.5, 100, policy('nearest'))).toEqual({ letter: 'B', percentage: 89.5 });
    expect(expectedCard(79.99, 100, policy('nearest'))).toEqual({ letter: 'C', percentage: 79.99 });
    expect(expectedCard(89.991, 100, policy('nearest'))).toEqual({ letter: 'B', percentage: 89.99 });
    expect(expectedCard(89.991, 100, policy('up'))).toEqual({ letter: 'A', percentage: 90 });
    expect(expectedCard(89.5, 100, policy('up'))).toEqual({ letter: 'B', percentage: 89.5 });
    expect(expectedCard(101, 100, policy('nearest')).letter).toBe('A');
    expect(expectedCard(10, 100, policy('nearest')).letter).toBe('E');
  });

  it('tells a card that ignored the rounding rule from a wrong one', () => {
    const up = expectedCard(89.991, 100, policy('up'));
    const nearest = expectedCard(89.991, 100, policy('nearest'));
    expect(judgeCard({ letter: 'A', percentage: 90 }, up, nearest)).toBe('match');
    expect(judgeCard({ letter: 'B', percentage: 89.99 }, up, nearest)).toBe('rounding-rule-ignored');
    expect(judgeCard({ letter: 'E', percentage: 89.99 }, up, nearest)).toBe('mismatch');
    expect(judgeCard({}, up, nearest)).toBe('mismatch');
  });
});

describe('the grade-overview recomputation', () => {
  const grades = [
    { studentId: 'a', courseId: 'c', sectionId: 's', numericGrade: 90.004, gpaPoints: 4 },
    { studentId: 'b', courseId: 'c', sectionId: 's', numericGrade: 35, gpaPoints: 0 },
    { studentId: 'c', courseId: 'c', sectionId: 's', numericGrade: 60, gpaPoints: 2, letterGrade: 'NG' },
    { studentId: 'd', courseId: 'other', sectionId: 's2', numericGrade: 99 },
    { studentId: 'e', courseId: 'c', sectionId: 's', numericGrade: null },
  ];

  it('averages per student, judges against the pass mark and a terminal letter', () => {
    const row = recomputeCoursePerformance(grades, 'c', { minimumPassingGrade: 40, roundingRule: 'nearest', letterGrades: [{ letter: 'NG', isTerminalFail: true }] });
    expect(row).toEqual({ sectionCount: 1, studentCount: 3, avgGrade: (90 + 35 + 60) / 3, avgGpa: 2, passRate: 100 / 3 });
    expect(samePerformance(row, { ...row, avgGrade: row.avgGrade + 0.005 })).toBe(true);
    expect(samePerformance(row, { ...row, studentCount: 4 })).toBe(false);
    expect(samePerformance(row, undefined)).toBe(false);
  });
});

describe('the QA harness', () => {
  it('never parses an empty or 204 body as JSON', async () => {
    expect(parseBody('')).toBeUndefined();
    expect(parseBody('  ')).toBeUndefined();
    expect(parseBody('<html>')).toBeUndefined();
    expect(parseBody('{"a":1}')).toEqual({ a: 1 });
    const api = new Api(async () => ({ status: 204, text: async () => '' }), 'https://api.example.test/', 'tok');
    expect(await api.delete('/x', { schoolId: SCHOOL })).toMatchObject({ status: 204, body: undefined });
    const err = new Api(async () => ({ status: 409, text: async () => '{"statusCode":409,"errorCode":"CONFLICT","code":"SECTION_NOT_CLOSED"}' }), 'https://h', 't');
    expect(statusText(await err.post('/y'))).toBe('409 SECTION_NOT_CLOSED');
    expect(errorCodeOf({ errorCode: 'EXAM_LOCKED' })).toBe('EXAM_LOCKED');
  });

  it('sends the query and body it is given', async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    const api = new Api(async (url, init) => { calls.push({ url, body: init.body }); return { status: 200, text: async () => '[]' }; }, 'https://h/prod/', 't');
    await api.post('/academics/sections/s/close', { reason: 'other' }, { schoolId: SCHOOL, skip: undefined });
    expect(calls[0].url).toBe(`https://h/prod/academics/sections/s/close?schoolId=${SCHOOL}`);
    expect(JSON.parse(calls[0].body!)).toEqual({ reason: 'other' });
  });

  it('runs only on the tenant the operator names, and never on production', () => {
    expect(() => assertTestTenant({ name: 'qa-tenant', tenantTag: 'internal-dev' }, 'qa-tenant')).not.toThrow();
    expect(() => assertTestTenant({ name: 'qa-tenant' }, 'qa-tenant')).not.toThrow();
    expect(() => assertTestTenant({ name: 'qa-tenant', tenantTag: 'production' }, 'qa-tenant')).toThrow(/production/);
    expect(() => assertTestTenant({ name: 'qa-tenant', tenantTag: 'pilot' }, 'qa-tenant')).toThrow(/internal-dev/);
    expect(() => assertTestTenant({ name: 'qa-tenant' }, 'other')).toThrow(/--confirm-tenant/);
    expect(() => assertTestTenant(undefined, 'qa-tenant')).toThrow(/could not be read/);
  });

  it('a role token must be another role of the same tenant', () => {
    expect(() => assertRoleToken(jwt({ 'custom:tenantId': 't1', 'custom:userRole': 'TenantUser' }), 't1', 'teacher')).not.toThrow();
    expect(() => assertRoleToken(jwt({ 'custom:tenantId': 't2', 'custom:userRole': 'TenantUser' }), 't1', 'teacher')).toThrow(/another tenant/);
    expect(() => assertRoleToken(jwt({ 'custom:tenantId': 't1', 'custom:userRole': 'TenantAdmin' }), 't1', 'teacher')).toThrow(/TenantAdmin/);
  });

  it('the report keeps statuses, codes and counts, and refuses an identifier', () => {
    const r = new Recorder();
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    r.section('lifecycle');
    r.status('POST /academics/sections/{id}/reopen replay', { status: 409, code: 'SECTION_NOT_CLOSED' }, 409, 'SECTION_NOT_CLOSED');
    r.status('POST /academics/sections/{id}/close', { status: 500 }, 200);
    r.skip('audit row', 'acadAuditCoverage off');
    const report = renderChecks(r.checks, { title: 'QA', environment: 'prod', date: '2026-11-22' });
    expect(report).toContain('1 passed, 1 failed, 1 skipped.');
    expect(report).toContain('| lifecycle | POST /academics/sections/{id}/reopen replay | pass | 409 SECTION_NOT_CLOSED; expected 409 SECTION_NOT_CLOSED |');
    expect(r.failed()).toBe(true);
    expect(sanitizationIssues(report)).toEqual([]);
    r.record(`school ${SCHOOL}`, 'pass');
    expect(() => renderChecks(r.checks, { title: 'QA', environment: 'prod', date: '2026-11-22' })).toThrow(/not sanitized: it contains a UUID/);
    expect(() => renderChecks([{ area: 'a', name: 'n', verdict: 'pass', detail: 'host x.execute-api.ap-south-1.amazonaws.com' }], { title: 'QA', environment: 'prod', date: '2026-11-22' }))
      .toThrow(/an AWS host/);
  });
});

describe('every route the QA scripts call is in the API source spec', () => {
  const spec = JSON.parse(fs.readFileSync(path.join(__dirname, '../../server/lib/tenant-api-prod.json'), 'utf8')) as { paths: Record<string, Record<string, unknown>> };
  const shape = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
  const known = new Map(Object.entries(spec.paths).map(([p, ops]) => [shape(p), new Set(Object.keys(ops).map((m) => m.toUpperCase()))]));

  /** `api.<method>(<path literal>` calls, with `${…}` read as a path parameter. */
  function calls(file: string): Array<{ method: string; path: string }> {
    const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const out: Array<{ method: string; path: string }> = [];
    for (const m of src.matchAll(/\b(?:api|role)\.(get|post|put|patch|delete)(?:<[^>(]*>)?\(\s*[`']((?:\/|\$\{base\})[^`']*)[`']/g)) {
      const literal = m[2].replace(/^\$\{base\}/, '/academics/schools/{}/years/{}/students/{}');
      out.push({ method: m[1].toUpperCase(), path: shape(literal.replace(/\$\{[^}]+\}/g, '{}')) });
    }
    for (const m of src.matchAll(/(?:const|let)\s+(?!base\b)\w+\s*=\s*[`'](\/(?:academics|schools|tenants)[^`']*)[`']/g)) {
      out.push({ method: '*', path: shape(m[1].replace(/\$\{[^}]+\}/g, '{}')) });
    }
    return out;
  }

  it.each(['academics-wave1-writes.ts', 'academics-wave1-behaviour.ts', 'lib/wave1-run.ts'])('%s', (file) => {
    const used = calls(file);
    expect(used.length).toBeGreaterThan(5);
    const missing = used.filter((c) => !(c.method === '*' ? known.has(c.path) : known.get(c.path)?.has(c.method))).map((c) => `${c.method} ${c.path}`);
    expect(missing).toEqual([]);
  });
});

describe('pilot exam fixtures (the A1 exam suites)', () => {
  it('a course whose codes are a zero-padded copy of the school\'s does not fit the exam', () => {
    const courses = [{ courseId: 'a', gradeLevels: ['06'] }, { courseId: 'b', gradeLevels: ['6', '7'] }, { courseId: 'c', gradeLevels: ['6'], isActive: false }];
    expect(coursesForExamGrades(courses, ['6']).map((c) => c.courseId)).toEqual(['b']);
  });

  it('creates courses with the school\'s own codes when none teaches the exam grade', async () => {
    const posts: Array<{ path: string; body: any }> = [];
    const client = {
      get: async (path: string) => (path.startsWith('/schools/')
        ? { status: 200, data: { enabledGradeLevels: ['LKG', '6', '7'] } }
        : { status: 200, data: { items: [{ courseId: 'old', gradeLevels: ['06', '07'] }] } }),
      post: async (path: string, body: any) => { posts.push({ path, body }); return { status: 201, data: { courseId: `new-${posts.length}` } }; },
    };
    const fixture = await examCourseFixture(client as never, SCHOOL, 2, 'AB12CD', ['06']);
    expect(fixture).toEqual({ gradeLevels: ['6'], courseIds: ['new-1', 'new-2'], createdCourseIds: ['new-1', 'new-2'] });
    expect(posts.every((p) => p.path === '/academics/courses' && JSON.stringify(p.body.gradeLevels) === '["6"]')).toBe(true);
    expect(createExamSchema.safeParse(examBody({ schoolId: SCHOOL, academicYearId: YEAR, termId: TERM, examType: 'final', gradeLevels: fixture.gradeLevels, name: 'A.4 smoke', date: '2026-06-01' })).success).toBe(true);
  });
});
