/**
 * ATT-S0.01 (#1653): the pure half of the read-only attendance baseline.
 * `reconcile` turns one snapshot of the attendance read surfaces into
 * labelled readings and drift findings. A reading names its endpoint, date
 * or month, window, scope and predicate, so two readings that answer
 * different questions are reported side by side and never forced equal. A
 * finding is a disagreement that no predicate or window explains.
 *
 * Only counts, categories and route templates reach the report.
 */

export type SectionCategory = 'operational' | 'no-course' | 'inactive' | 'closed';

export interface ClassroomRow {
  sectionId: string;
  courseId?: string;
  isActive?: unknown;
  status?: string;
}

export interface OverviewSection {
  sectionId: string;
  studentCount: number;
  recordedCount: number;
  isComplete: boolean;
  takenAt?: string;
}

export interface SectionDay {
  sectionId: string;
  /** Students on the roster as of the date (GET /academics/sections/{id}/students?date=). */
  roster: string[];
  /** Students on the roster now (the same route without a date): the overview counts this one. */
  currentRoster: string[];
  /** Section-attendance rows for the date (GET /academics/section-attendance). */
  rows: string[];
  /** Any list answer for this section that said hasMore. */
  truncated?: boolean;
}

export interface BaselineSnapshot {
  date: string;
  month: string;
  classrooms: ClassroomRow[];
  classroomsTruncated?: boolean;
  summarySectionIds: string[];
  overview?: { totalSections: number; sectionsWithAttendance: number; sections: OverviewSection[] };
  monthly?: { rowCount: number; excludedTestRecords: number; schoolDays: number; missingOnDate?: string[]; missingDays: number };
  enrollmentsByStatus?: Record<string, number>;
  sectionDays: SectionDay[];
}

export interface Reading {
  endpoint: string;
  when: string;
  window: string;
  scope: string;
  predicate: string;
  count: number;
}

export type FindingCode =
  | 'SUMMARY_SECTION_NOT_OPERATIONAL'
  | 'OPERATIONAL_SECTION_MISSING_FROM_SUMMARY'
  | 'OVERVIEW_SECTION_NOT_OPERATIONAL'
  | 'OPERATIONAL_SECTION_MISSING_FROM_OVERVIEW'
  | 'ROW_NOT_ON_ROSTER'
  | 'OVERVIEW_RECORDED_COUNT_DRIFT'
  | 'OVERVIEW_ROSTER_COUNT_DRIFT'
  | 'MARKER_WITHOUT_ROWS'
  | 'ROWS_WITHOUT_MARKER'
  | 'MISSING_DAY_LISTS_TAKEN_SECTION'
  | 'TRUNCATED_READ';

export interface Finding {
  code: FindingCode;
  /** How many sections (or rows, for ROW_NOT_ON_ROSTER) show it. */
  count: number;
}

export interface Sizing {
  sections: number;
  maxRoster: number;
  maxRowsPerSectionDay: number;
  rowsOnDate: number;
}

export interface Baseline {
  readings: Reading[];
  categories: Record<SectionCategory, number>;
  findings: Finding[];
  sizing: Sizing;
}

const live = (v: unknown) => v === undefined || v === true || v === 'true';

export function categoryOf(row: ClassroomRow): SectionCategory {
  if (!row.courseId) return 'no-course';
  if (!live(row.isActive)) return 'inactive';
  if (row.status === 'closed') return 'closed';
  return 'operational';
}

export function reconcile(s: BaselineSnapshot): Baseline {
  const categories: Record<SectionCategory, number> = { operational: 0, 'no-course': 0, inactive: 0, closed: 0 };
  for (const c of s.classrooms) categories[categoryOf(c)]++;
  const operational = new Set(s.classrooms.filter((c) => categoryOf(c) === 'operational').map((c) => c.sectionId));
  const year = 'academic year (caller scope)';

  const readings: Reading[] = [
    { endpoint: 'GET /academics/sections', when: 'now', window: 'none', scope: year, predicate: 'every row listed', count: s.classrooms.length },
    ...(['operational', 'no-course', 'inactive', 'closed'] as const).map((k) => ({
      endpoint: 'GET /academics/sections', when: 'now', window: 'none', scope: year, predicate: `category ${k}`, count: categories[k],
    })),
    { endpoint: 'GET /academics/sections/summary', when: s.date, window: 'one day', scope: year, predicate: 'rows answered', count: s.summarySectionIds.length },
  ];
  if (s.overview) {
    readings.push(
      { endpoint: 'GET /academics/attendance/overview', when: s.date, window: 'one day', scope: year, predicate: 'sectionCompletion.totalSections', count: s.overview.totalSections },
      { endpoint: 'GET /academics/attendance/overview', when: s.date, window: 'one day', scope: year, predicate: 'sectionCompletion.sectionsWithAttendance', count: s.overview.sectionsWithAttendance },
    );
  }
  if (s.monthly) {
    readings.push(
      { endpoint: 'GET /academics/attendance/monthly-report', when: s.month, window: 'month to date', scope: year, predicate: 'student rows', count: s.monthly.rowCount },
      { endpoint: 'GET /academics/attendance/monthly-report', when: s.month, window: 'month to date', scope: year, predicate: 'excluded test records', count: s.monthly.excludedTestRecords },
      { endpoint: 'GET /academics/attendance/monthly-report', when: s.month, window: 'month to date', scope: year, predicate: 'school days', count: s.monthly.schoolDays },
      { endpoint: 'GET /academics/attendance/monthly-report', when: s.month, window: 'month to date', scope: year, predicate: 'days with a missing classroom', count: s.monthly.missingDays },
    );
    if (s.monthly.missingOnDate) {
      readings.push({ endpoint: 'GET /academics/attendance/monthly-report', when: s.date, window: 'one day', scope: year, predicate: 'missing-classroom section ids on the date (a daily missing-register count)', count: s.monthly.missingOnDate.length });
    }
  }
  for (const [status, n] of Object.entries(s.enrollmentsByStatus ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    readings.push({ endpoint: 'GET /academics/schools/{school}/years/{year}/enrollments/summary', when: 'now', window: 'none', scope: 'academic year', predicate: `enrollment status ${status}`, count: n });
  }

  const tally = new Map<FindingCode, number>();
  const add = (code: FindingCode, n = 1) => n > 0 && tally.set(code, (tally.get(code) ?? 0) + n);

  const summary = new Set(s.summarySectionIds);
  for (const id of summary) if (!operational.has(id)) add('SUMMARY_SECTION_NOT_OPERATIONAL');
  for (const id of operational) if (!summary.has(id)) add('OPERATIONAL_SECTION_MISSING_FROM_SUMMARY');

  const overview = new Map((s.overview?.sections ?? []).map((o) => [o.sectionId, o]));
  if (s.overview) {
    for (const id of overview.keys()) if (!operational.has(id)) add('OVERVIEW_SECTION_NOT_OPERATIONAL');
    for (const id of operational) if (!overview.has(id)) add('OPERATIONAL_SECTION_MISSING_FROM_OVERVIEW');
  }

  const missing = new Set(s.monthly?.missingOnDate ?? []);
  let maxRoster = 0;
  let maxRows = 0;
  let rowsOnDate = 0;
  let rosterMoved = 0;
  for (const d of s.sectionDays) {
    const roster = new Set(d.roster);
    const onRoster = d.rows.filter((id) => roster.has(id)).length;
    add('ROW_NOT_ON_ROSTER', d.rows.length - onRoster);
    maxRoster = Math.max(maxRoster, d.roster.length);
    maxRows = Math.max(maxRows, d.rows.length);
    rowsOnDate += d.rows.length;
    if (d.truncated) add('TRUNCATED_READ');
    const current = new Set(d.currentRoster);
    if (current.size !== roster.size || d.roster.some((id) => !current.has(id))) rosterMoved++;
    const o = overview.get(d.sectionId);
    if (o) {
      if (o.recordedCount !== d.rows.filter((id) => current.has(id)).length) add('OVERVIEW_RECORDED_COUNT_DRIFT');
      if (o.studentCount !== current.size) add('OVERVIEW_ROSTER_COUNT_DRIFT');
      if (o.takenAt && d.rows.length === 0) add('MARKER_WITHOUT_ROWS');
      if (!o.takenAt && d.rows.length > 0) add('ROWS_WITHOUT_MARKER');
    }
    if (missing.has(d.sectionId) && d.rows.length > 0) add('MISSING_DAY_LISTS_TAKEN_SECTION');
  }
  if (s.classroomsTruncated) add('TRUNCATED_READ');
  readings.push({
    endpoint: 'GET /academics/sections/{section}/students', when: `${s.date} vs now`, window: 'one day', scope: 'operational sections read',
    predicate: 'sections whose roster on the date differs from today\'s (the overview counts today\'s roster)', count: rosterMoved,
  });

  const findings = [...tally.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => a.code.localeCompare(b.code));
  return { readings, categories, findings, sizing: { sections: s.sectionDays.length, maxRoster, maxRowsPerSectionDay: maxRows, rowsOnDate } };
}

export function renderBaseline(b: Baseline, meta: { environment: string; date: string; month: string; commit?: string }): string {
  const lines = [
    '# Attendance baseline (ATT-S0.01, read-only)',
    '',
    `Environment ${meta.environment}; sampled date ${meta.date}; month ${meta.month}${meta.commit ? `; commit ${meta.commit}` : ''}.`,
    '',
    '## Readings',
    '',
    '| Endpoint | When | Window | Scope | Predicate | Count |',
    '|---|---|---|---|---|---|',
    ...b.readings.map((r) => `| ${r.endpoint} | ${r.when} | ${r.window} | ${r.scope} | ${r.predicate} | ${r.count} |`),
    '',
    '## Drift',
    '',
    ...(b.findings.length ? b.findings.map((f) => `- ${f.code}: ${f.count}`) : ['- none']),
    '',
    '## Sizing for #1665',
    '',
    `- Sections read on the date: ${b.sizing.sections}`,
    `- Largest roster: ${b.sizing.maxRoster}`,
    `- Most rows in one section-day: ${b.sizing.maxRowsPerSectionDay}`,
    `- Rows on the date: ${b.sizing.rowsOnDate}`,
    '',
  ];
  return lines.join('\n');
}
