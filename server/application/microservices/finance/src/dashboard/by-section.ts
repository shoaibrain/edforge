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
