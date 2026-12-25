import { sameYear } from '../../fee-structures/fee-billable';

export interface NamedYear {
  yearId: string;
  name: string;
  shortName?: string;
}

interface YearLabelled {
  academicYear?: string;
  academicYearId?: string;
  lineItems?: Array<{ feeStructureId?: string }>;
}

/**
 * The same bills, each showing the name its year has now. What is stored is not
 * changed. A bill's own year id decides; a label no year has is traced through
 * the bill's fees.
 */
export async function nameByCurrentYear<T extends YearLabelled>(
  bills: T[],
  years: readonly NamedYear[] | null | undefined,
  readFees: (ids: string[]) => Promise<Array<{ feeStructureId: string; academicYearId?: string }>>,
): Promise<T[]> {
  if (!years?.length) return bills;
  const named = (label: string) => years.find(y => y.yearId === label || sameYear(y.name, label))
    ?? years.find(y => !!y.shortName && sameYear(y.shortName, label));
  const own = (bill: T) => (bill.academicYearId ? years.find(y => y.yearId === bill.academicYearId) : undefined);
  const feeIdsOf = (bill: T) => (bill.lineItems ?? []).map(li => li.feeStructureId).filter((id): id is string => !!id);
  const ids = [...new Set(bills.filter(b => !!b.academicYear && !own(b) && !named(b.academicYear)).flatMap(feeIdsOf))];
  const fees = ids.length ? await readFees(ids) : [];
  const yearOfFee = new Map(fees.map(f => [f.feeStructureId, f.academicYearId]));
  return bills.map(bill => {
    if (!bill.academicYear) return bill;
    let year = own(bill) ?? named(bill.academicYear);
    if (!year) {
      const bound = new Set(feeIdsOf(bill).map(id => yearOfFee.get(id)).filter(Boolean));
      year = bound.size === 1 ? years.find(y => bound.has(y.yearId)) : undefined;
    }
    return year && year.name !== bill.academicYear ? { ...bill, academicYear: year.name } : bill;
  });
}
