import { fromPaisa } from '../common/utils/money';

/** #2365 — billed, paid and still owed for one class section of one grade. */
export interface SectionBreakdown {
  gradeLevel: string;
  /** The class section letter in `bySectionYear`; null when the student has none that year, or the invoice is from another year. */
  section: string | null;
  invoiceCount: number;
  totalInvoiced: number;
  totalCollected: number;
  outstanding: number;
}

export interface SectionTally {
  gradeLevel: string;
  section: string | null;
  invoiceCount: number;
  invoicedPaisa: number;
  collectedPaisa: number;
  outstandingPaisa: number;
}

export function addToSection(
  map: Map<string, SectionTally>,
  gradeLevel: string,
  section: string | null,
  amounts: { invoicedPaisa: number; collectedPaisa: number; outstandingPaisa: number },
): void {
  const key = `${gradeLevel}\u0000${section ?? ''}`;
  const row = map.get(key) ?? { gradeLevel, section, invoiceCount: 0, invoicedPaisa: 0, collectedPaisa: 0, outstandingPaisa: 0 };
  row.invoiceCount++;
  row.invoicedPaisa += amounts.invoicedPaisa;
  row.collectedPaisa += amounts.collectedPaisa;
  row.outstandingPaisa += amounts.outstandingPaisa;
  map.set(key, row);
}

/** Rows by grade, then section, the no-section row of a grade last. */
export function sectionRows(map: Map<string, SectionTally>): SectionBreakdown[] {
  return [...map.values()]
    .sort((a, b) =>
      a.gradeLevel.localeCompare(b.gradeLevel)
      || (a.section === null ? 1 : 0) - (b.section === null ? 1 : 0)
      || (a.section ?? '').localeCompare(b.section ?? ''))
    .map((r) => ({
      gradeLevel: r.gradeLevel,
      section: r.section,
      invoiceCount: r.invoiceCount,
      totalInvoiced: fromPaisa(r.invoicedPaisa),
      totalCollected: fromPaisa(r.collectedPaisa),
      outstanding: fromPaisa(r.outstandingPaisa),
    }));
}

/** Who in a section owes money past its due date; most owed first. */
export interface LateInSection {
  gradeLevel: string;
  section: string | null;
  students: Array<{ studentId: string; studentName: string; amountDue: number }>;
}

export type LateTally = Map<string, { gradeLevel: string; section: string | null; students: Map<string, { studentName: string; paisa: number }> }>;

export function addLate(
  map: LateTally,
  gradeLevel: string,
  section: string | null,
  late: { studentId: string; studentName: string; paisa: number },
): void {
  const key = `${gradeLevel}\u0000${section ?? ''}`;
  const row = map.get(key) ?? { gradeLevel, section, students: new Map() };
  const student = row.students.get(late.studentId) ?? { studentName: late.studentName, paisa: 0 };
  student.paisa += late.paisa;
  row.students.set(late.studentId, student);
  map.set(key, row);
}

export function lateRows(map: LateTally): LateInSection[] {
  return [...map.values()].map(({ gradeLevel, section, students }) => ({
    gradeLevel,
    section,
    students: [...students]
      .sort(([, a], [, b]) => b.paisa - a.paisa || a.studentName.localeCompare(b.studentName))
      .map(([studentId, s]) => ({ studentId, studentName: s.studentName, amountDue: fromPaisa(s.paisa) })),
  }));
}
