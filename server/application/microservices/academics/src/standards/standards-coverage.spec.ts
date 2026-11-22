/**
 * ACAD-8.B06 (#1255.6) — coverage: outcomes under a course's aligned
 * standards that apply to the grade, and those a published classwork item or
 * an exam paper of the year names. Paging over DynamoDB Local is in
 * standards-coverage.integration.spec.ts.
 */
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { LearningStandardsController } from './learning-standards.controller';
import { StandardsCoverageService } from './standards-coverage.service';

const ctx = { tenantId: 't', userId: 'head-1', jwtToken: 'j', role: 'User' } as any;
const YEAR = 'dddddddd-0000-4000-8000-000000000001';
const OLD_YEAR = 'dddddddd-0000-4000-8000-000000000002';
const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BAND, G4A, G4B, G5A, OTHER] = [1, 2, 3, 4, 5].map(id);

function build(rows: Record<string, any[]>) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: Object.entries(rows).filter(([p]) => p === prefix).flatMap(([, v]) => v), hasMore: false })),
  };
  const catalogue = [
    { learningStandardId: BAND, learningStandardItemCode: 'SCI.B2', gradeLevels: ['4', '5'] },
    { learningStandardId: G4A, parentLearningStandardId: BAND, learningStandardItemCode: 'SCI.4.1', gradeLevels: ['4'] },
    { learningStandardId: G4B, parentLearningStandardId: BAND, learningStandardItemCode: 'SCI.4.2', gradeLevels: ['4'] },
    { learningStandardId: G5A, parentLearningStandardId: BAND, learningStandardItemCode: 'SCI.5.1', gradeLevels: ['5'] },
    { learningStandardId: OTHER, learningStandardItemCode: 'ART.1', gradeLevels: [] },
  ];
  return new StandardsCoverageService(ddb, { all: jest.fn().mockResolvedValue(catalogue) } as never);
}

describe('StandardsCoverageService', () => {
  const course = { entityType: 'COURSE', courseId: 'c-sci', courseCode: 'SCI', courseName: 'Science', isActive: true, gradeLevels: ['4', '5'], learningStandardIds: [BAND] };
  const rows = {
    [`COURSE#${SCHOOL}#`]: [course, { ...course, courseId: 'c-none', courseCode: 'NONE', learningStandardIds: [] }],
    [`SECTION#${SCHOOL}#`]: [
      { entityType: 'SECTION', sectionId: 's1', courseId: 'c-sci', academicYearId: YEAR },
      { entityType: 'SECTION', sectionId: 's-old', courseId: 'c-sci', academicYearId: OLD_YEAR },
    ],
    [`CLASSWORK#${SCHOOL}#s1#`]: [
      { entityType: 'CLASSWORK', status: 'published', learningStandardIds: [G4A] },
      { entityType: 'CLASSWORK', status: 'draft', learningStandardIds: [G4B] },
      { entityType: 'CLASSWORK', status: 'scheduled', scheduledAt: '2099-01-01T00:00:00.000Z', learningStandardIds: [G4B] },
      { entityType: 'CLASSWORK', status: 'published', learningStandardIds: [BAND] },
    ],
    [`CLASSWORK#${SCHOOL}#s-old#`]: [{ entityType: 'CLASSWORK', status: 'published', learningStandardIds: [G5A] }],
    [`EXAM#${SCHOOL}#`]: [
      { entityType: 'EXAM', examId: 'e1', academicYearId: YEAR },
      { entityType: 'EXAM', examId: 'e-gone', academicYearId: YEAR, isActive: false },
    ],
    ['EXAM_COURSE#e1#']: [{ courseId: 'c-sci', learningStandardIds: [G5A] }],
    ['EXAM_COURSE#e-gone#']: [{ courseId: 'c-sci', learningStandardIds: [G4B] }],
  };

  it('per course and grade: outcomes under the aligned band for the grade, assessed by published items (not drafts or scheduled ones) and live exam papers of the year', async () => {
    const res = await build(rows).coverage({ schoolId: SCHOOL, academicYearId: YEAR }, ctx);
    expect(res.courses.map((r) => [r.courseCode, r.gradeLevel, r.aligned, r.assessed])).toEqual([['SCI', '4', 2, 1], ['SCI', '5', 1, 1]]);
    expect(res.courses[0]).toMatchObject({ alignedOutcomeIds: [G4A, G4B].sort(), assessedOutcomeIds: [G4A], evidence: { classworkItems: 2, examPapers: 1 } });
  });

  it('the grade filter keeps one row; a course with no alignment is left out', async () => {
    const res = await build(rows).coverage({ schoolId: SCHOOL, academicYearId: YEAR, gradeLevel: '5' }, ctx);
    expect(res.courses.map((r) => [r.courseCode, r.gradeLevel])).toEqual([['SCI', '5']]);
    expect((await build({}).coverage({ schoolId: SCHOOL, academicYearId: YEAR }, ctx)).courses).toEqual([]);
  });
});

describe('coverage role table', () => {
  it('needs courses:view and a staff role at the school', async () => {
    const h = createAccessHarness({ service: 'academics', guards: new Map([[AcademicAggregatesStaffOnlyGuard, (_r, identity) => new AcademicAggregatesStaffOnlyGuard(identity)]]) });
    const out = await roleTable(h, { controller: LearningStandardsController, handler: LearningStandardsController.prototype.coverage, query: { schoolId: SCHOOL, academicYearId: YEAR } }, async () => undefined);
    expect(Object.keys(out).filter((p) => out[p] === 'allow').sort()).toEqual(['Principal', 'Teacher', 'TenantAdmin', 'VicePrincipal']);
  });
});
