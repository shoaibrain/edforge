import { categoryOf, reconcile, renderBaseline, type BaselineSnapshot } from './attendance-baseline';
import { sanitizationIssues } from './qa-harness';

const S = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const P = (n: number) => `10000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

function clean(): BaselineSnapshot {
  return {
    date: '2026-12-10',
    month: '2083-08',
    classrooms: [
      { sectionId: S(1), courseId: 'c', isActive: true },
      { sectionId: S(2), courseId: 'c', isActive: 'true' },
      { sectionId: S(3), courseId: 'c', isActive: true, status: 'closed' },
      { sectionId: S(4), isActive: true },
      { sectionId: S(5), courseId: 'c', isActive: false },
    ],
    summarySectionIds: [S(1), S(2)],
    overview: {
      totalSections: 2,
      sectionsWithAttendance: 1,
      sections: [
        { sectionId: S(1), studentCount: 2, recordedCount: 2, isComplete: true, takenAt: 't' },
        { sectionId: S(2), studentCount: 1, recordedCount: 0, isComplete: false },
      ],
    },
    monthly: { rowCount: 3, excludedTestRecords: 0, schoolDays: 8, missingOnDate: [S(2)], missingDays: 1 },
    enrollmentsByStatus: { enrolled: 3, provisional: 1 },
    sectionDays: [
      { sectionId: S(1), roster: [P(1), P(2)], currentRoster: [P(1), P(2)], rows: [P(1), P(2)] },
      { sectionId: S(2), roster: [P(3)], currentRoster: [P(3)], rows: [] },
    ],
  };
}

describe('attendance baseline reconciliation (#1653)', () => {
  it('classifies classrooms by the one section rule', () => {
    expect(clean().classrooms.map(categoryOf)).toEqual(['operational', 'operational', 'closed', 'no-course', 'inactive']);
  });

  it('a consistent snapshot has no drift and labels different windows separately', () => {
    const b = reconcile(clean());
    expect(b.findings).toEqual([]);
    expect(b.categories).toEqual({ operational: 2, 'no-course': 1, inactive: 1, closed: 1 });
    const listed = b.readings.find((r) => r.predicate === 'every row listed')!;
    const daily = b.readings.find((r) => r.predicate.startsWith('missing-classroom section ids'))!;
    expect(listed.count).toBe(5);
    expect(daily).toMatchObject({ when: '2026-12-10', window: 'one day', count: 1 });
    expect(b.sizing).toEqual({ sections: 2, maxRoster: 2, maxRowsPerSectionDay: 2, rowsOnDate: 2 });
  });

  it('a roster that moved since the date is a reading, not drift', () => {
    const s = clean();
    s.sectionDays[0] = { sectionId: S(1), roster: [P(1), P(2)], currentRoster: [P(1), P(2), P(9)], rows: [P(1), P(2)] };
    s.overview!.sections[0].studentCount = 3;
    const b = reconcile(s);
    expect(b.findings).toEqual([]);
    expect(b.readings.find((r) => r.predicate.startsWith('sections whose roster'))!.count).toBe(1);
  });

  it('the golden drift fixture fails every reconciliation check', () => {
    const s = clean();
    s.summarySectionIds = [S(1), S(3)];
    s.overview!.sections.push({ sectionId: S(4), studentCount: 0, recordedCount: 0, isComplete: false });
    s.overview!.sections[1] = { sectionId: S(2), studentCount: 4, recordedCount: 1, isComplete: false, takenAt: 't' };
    s.overview!.sections.splice(0, 1);
    s.sectionDays = [
      { sectionId: S(1), roster: [P(1)], currentRoster: [P(1)], rows: [P(1), P(7)] },
      { sectionId: S(2), roster: [P(3)], currentRoster: [P(3)], rows: [], truncated: true },
    ];
    s.monthly!.missingOnDate = [S(1)];
    s.classroomsTruncated = true;

    const codes = Object.fromEntries(reconcile(s).findings.map((f) => [f.code, f.count]));
    expect(codes).toEqual({
      SUMMARY_SECTION_NOT_OPERATIONAL: 1,
      OPERATIONAL_SECTION_MISSING_FROM_SUMMARY: 1,
      OVERVIEW_SECTION_NOT_OPERATIONAL: 1,
      OPERATIONAL_SECTION_MISSING_FROM_OVERVIEW: 1,
      ROW_NOT_ON_ROSTER: 1,
      OVERVIEW_RECORDED_COUNT_DRIFT: 1,
      OVERVIEW_ROSTER_COUNT_DRIFT: 1,
      MARKER_WITHOUT_ROWS: 1,
      MISSING_DAY_LISTS_TAKEN_SECTION: 1,
      TRUNCATED_READ: 2,
    });
  });

  it('flags rows saved without a taken marker', () => {
    const s = clean();
    delete s.overview!.sections[0].takenAt;
    expect(reconcile(s).findings).toEqual([{ code: 'ROWS_WITHOUT_MARKER', count: 1 }]);
  });

  it('the report carries counts only and passes the evidence sanitizer', () => {
    const report = renderBaseline(reconcile(clean()), { environment: 'non-prod', date: '2026-12-10', month: '2083-08' });
    expect(report).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(sanitizationIssues(report)).toEqual([]);
  });
});
