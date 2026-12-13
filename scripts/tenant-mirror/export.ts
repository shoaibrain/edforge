import { Pseudonymizer, type LeakHit, type PseudonymizeReport, type RecordKind } from './pseudonymize';
import { ReadClient, itemsOf } from './read-client';

export interface Endpoint {
  name: string;
  path: string;
  kind: RecordKind;
  /** Fan out once per item of an earlier endpoint, binding {itemId}. */
  each?: string;
}

/**
 * What the mirror reads from the source school. Paths take {schoolId}, {yearId}
 * and, for fan-outs, {itemId}. A probe run reports which ones answer 200 so the
 * list can be corrected before a full export.
 */
export const EXPORT_PLAN: Endpoint[] = [
  { name: 'tenantSettings', path: '/tenants/my/settings', kind: 'structure' },
  { name: 'school', path: '/schools/{schoolId}', kind: 'structure' },
  { name: 'configuration', path: '/schools/{schoolId}/configuration', kind: 'structure' },
  { name: 'academicYears', path: '/schools/{schoolId}/academic-years', kind: 'structure' },
  { name: 'gradingPeriods', path: '/schools/{schoolId}/academic-years/{yearId}/grading-periods', kind: 'structure' },
  { name: 'yearHolidays', path: '/schools/{schoolId}/academic-years/{yearId}/holidays', kind: 'structure' },
  { name: 'calendars', path: '/schools/{schoolId}/calendars', kind: 'structure' },
  { name: 'calendarDates', path: '/schools/{schoolId}/calendar-dates', kind: 'structure' },
  { name: 'calendarBlocks', path: '/calendar-blocks?schoolId={schoolId}', kind: 'structure' },
  { name: 'shiftProfile', path: '/schools/{schoolId}/shift-profile', kind: 'structure' },
  { name: 'bellSchedules', path: '/schools/{schoolId}/bell-schedules', kind: 'structure' },
  { name: 'classPeriods', path: '/schools/{schoolId}/class-periods', kind: 'structure' },
  { name: 'locations', path: '/schools/{schoolId}/locations', kind: 'structure' },
  { name: 'departments', path: '/schools/{schoolId}/departments', kind: 'structure' },
  { name: 'courses', path: '/academics/courses?schoolId={schoolId}', kind: 'structure' },
  { name: 'courseOfferings', path: '/academics/course-offerings?schoolId={schoolId}', kind: 'structure' },
  { name: 'sections', path: '/academics/sections?schoolId={schoolId}&academicYearId={yearId}', kind: 'structure' },
  { name: 'gradeLevelRules', path: '/academics/grade-level-rules?schoolId={schoolId}', kind: 'structure' },
  { name: 'gradingPolicies', path: '/academics/grading-policies?schoolId={schoolId}', kind: 'structure' },
  { name: 'examPattern', path: '/academics/exams/exam-pattern?schoolId={schoolId}', kind: 'structure' },
  { name: 'exams', path: '/academics/exams?schoolId={schoolId}&academicYearId={yearId}', kind: 'structure' },
  { name: 'promotionRules', path: '/academics/promotion-rules?schoolId={schoolId}', kind: 'structure' },
  { name: 'attendancePolicy', path: '/academics/attendance/policy?schoolId={schoolId}', kind: 'structure' },
  { name: 'feeStructures', path: '/finance/schools/{schoolId}/fee-structures', kind: 'structure' },
  { name: 'discountRules', path: '/finance/schools/{schoolId}/discount-rules', kind: 'structure' },
  { name: 'staff', path: '/schools/{schoolId}/staff', kind: 'person' },
  { name: 'schoolUsers', path: '/schools/{schoolId}/users', kind: 'person' },
  { name: 'students', path: '/academics/students?schoolId={schoolId}', kind: 'person' },
  { name: 'gradeCounts', path: '/academics/students/grade-counts?schoolId={schoolId}', kind: 'structure' },
  { name: 'enrollments', path: '/academics/schools/{schoolId}/years/{yearId}/enrollments', kind: 'person' },
  { name: 'sectionRosters', path: '/academics/sections/{itemId}/students?schoolId={schoolId}', kind: 'person', each: 'sections' },
  { name: 'guardians', path: '/academics/schools/{schoolId}/guardians', kind: 'person' },
  { name: 'families', path: '/academics/schools/{schoolId}/families', kind: 'person' },
  { name: 'attendance', path: '/academics/attendance?schoolId={schoolId}&academicYearId={yearId}', kind: 'person' },
  { name: 'sectionAttendance', path: '/academics/section-attendance?schoolId={schoolId}&academicYearId={yearId}', kind: 'person' },
  { name: 'staffAttendance', path: '/schools/{schoolId}/staff-attendance', kind: 'person' },
  { name: 'studentAccounts', path: '/finance/schools/{schoolId}/student-accounts', kind: 'person' },
  { name: 'invoices', path: '/finance/schools/{schoolId}/invoices', kind: 'person' },
  { name: 'payments', path: '/finance/schools/{schoolId}/payments', kind: 'person' },
  { name: 'agreements', path: '/finance/schools/{schoolId}/agreements', kind: 'person' },
  { name: 'creditNotes', path: '/finance/schools/{schoolId}/credit-notes', kind: 'person' },
  { name: 'refunds', path: '/finance/schools/{schoolId}/refunds', kind: 'person' },
];

export interface ProbeLine {
  name: string;
  status: number;
  count?: number;
  pages?: number;
  keys: string[];
}

export interface MirrorBundle {
  format: 'edforge-tenant-mirror/v1';
  exportedAt: string;
  mirrorSchoolName: string;
  data: Record<string, unknown>;
  probe: ProbeLine[];
  report: PseudonymizeReport;
}

export class LeakDetected extends Error {
  constructor(readonly hits: LeakHit[]) {
    super(`refusing to emit the bundle: ${hits.length} personal value(s) survived pseudonymization at ${hits.slice(0, 10).map((h) => h.path).join(', ')}`);
  }
}

/** Key names of the first items, never values: safe to show in chat. */
export function keysOf(items: unknown[] | undefined, body: unknown): string[] {
  const src = items ? items.slice(0, 25) : [body];
  const keys = new Set<string>();
  for (const it of src) if (it && typeof it === 'object' && !Array.isArray(it)) Object.keys(it).forEach((k) => keys.add(k));
  // A key with a space or non-identifier characters could be data (a map keyed by a name); only count those.
  const safe = [...keys].filter((k) => /^[A-Za-z_$][\w$]{0,40}$/.test(k)).sort();
  const other = keys.size - safe.length;
  return other ? [...safe, `(${other} non-identifier keys)`] : safe;
}

const idOf = (x: unknown): string | undefined => {
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  for (const k of ['id', 'sectionId', 'yearId', 'academicYearId', 'schoolId']) if (typeof o[k] === 'string') return o[k] as string;
  return undefined;
};

export function pickCurrentYear(years: unknown[] | undefined): string | undefined {
  if (!years?.length) return undefined;
  const cur = years.find((y) => y && typeof y === 'object' && ((y as Record<string, unknown>).isCurrent === true));
  return idOf(cur ?? years[years.length - 1]);
}

export interface ExportOptions {
  client: ReadClient;
  schoolId: string;
  yearId?: string;
  mode: 'probe' | 'export';
  mappingKey: string;
  mirrorSchoolName: string;
  plan?: Endpoint[];
  only?: string[];
  onProgress?: (line: ProbeLine) => void;
}

export async function runExport(o: ExportOptions): Promise<MirrorBundle> {
  const plan = (o.plan ?? EXPORT_PLAN).filter((e) => !o.only || o.only.includes(e.name) || e.name === 'academicYears' || e.name === 'sections');
  const ps = new Pseudonymizer(o.mappingKey);
  const raw: Record<string, unknown[] | undefined> = {};
  const data: Record<string, unknown> = {};
  const probe: ProbeLine[] = [];
  let yearId = o.yearId;

  const fill = (p: string, itemId?: string) =>
    p.replace('{schoolId}', o.schoolId).replace('{yearId}', yearId ?? '').replace('{itemId}', itemId ?? '');

  for (const ep of plan) {
    if (ep.path.includes('{yearId}') && !yearId) {
      probe.push({ name: ep.name, status: 0, keys: [] });
      continue;
    }
    const targets = ep.each ? (raw[ep.each] ?? []).map(idOf).filter((x): x is string => !!x) : [undefined];
    const sliced = o.mode === 'probe' ? targets.slice(0, 1) : targets;
    const collected: unknown[] = [];
    let status = 0;
    let pages = 0;
    let single: unknown;
    for (const t of sliced) {
      const r = o.mode === 'probe'
        ? await o.client.request(fill(ep.path, t)).then((x) => ({ status: x.status, items: itemsOf(x.body), body: x.body, pages: 1 }))
        : await o.client.getAll(fill(ep.path, t));
      status = r.status;
      pages += r.pages;
      if (r.items) collected.push(...(ep.each ? [{ [`${ep.each}Id`]: t, items: r.items }] : r.items));
      else if (r.body !== undefined) single = r.body;
    }
    const isList = collected.length > 0 || single === undefined;
    raw[ep.name] = isList ? collected : undefined;
    if (ep.name === 'academicYears' && !yearId) yearId = pickCurrentYear(collected);
    const line: ProbeLine = { name: ep.name, status, count: isList ? collected.length : undefined, pages, keys: keysOf(ep.each ? collected.flatMap((c) => (c as { items: unknown[] }).items) : isList ? collected : undefined, single) };
    probe.push(line);
    o.onProgress?.(line);
    if (o.mode === 'export' && status === 200) data[ep.name] = ps.transform(ep.kind, isList ? collected : single);
  }

  if (o.mode === 'export') {
    const school = data.school as Record<string, unknown> | undefined;
    if (school) school.name = o.mirrorSchoolName;
    const hits = ps.leakCheck(data).filter((h) => h.rule !== 'collision');
    if (hits.length) throw new LeakDetected(hits);
  }

  return {
    format: 'edforge-tenant-mirror/v1',
    exportedAt: new Date().toISOString(),
    mirrorSchoolName: o.mirrorSchoolName,
    data,
    probe,
    report: ps.getReport(),
  };
}
