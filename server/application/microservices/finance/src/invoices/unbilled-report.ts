import type { Invoice } from '@aibrains/shared-types';
import type { FeeStructureEntity } from '../common/entities/fee-structure.entity';
import { fromPaisa, toPaisa } from '../common/utils/money';
import { feeFamilyOf, type FeeFamilies } from '../fee-structures/fee-families';

export interface UnbilledStudent {
  studentId: string;
  studentName: string;
  gradeLevel?: string;
  /** Recurring fees that apply to the child this period. */
  fees: FeeStructureEntity[];
}

export interface UnbilledChild {
  studentId: string;
  studentName: string;
  gradeLevel?: string;
  fees: Array<{ feeStructureId: string; name: string; estimatedAmount: number }>;
  estimatedAmount: number;
}

/** A fee's amount with tax; no pro-rating or discount, so it is an estimate. */
export const estimatedFeeAmount = (fee: Pick<FeeStructureEntity, 'amount' | 'taxRate'>): number =>
  fromPaisa(toPaisa(fee.amount) + Math.round((toPaisa(fee.amount) * (fee.taxRate ?? 0)) / 100));

/**
 * Children with an applicable recurring fee and no non-cancelled invoice
 * carrying the period for that fee (the fee's copies and versions count as
 * one). `inPeriod` says whether an invoice carries the period.
 */
export function findUnbilledChildren(
  students: readonly UnbilledStudent[],
  invoices: ReadonlyArray<Pick<Invoice, 'studentId' | 'status' | 'billingPeriod' | 'issuedDate' | 'lineItems'>>,
  families: FeeFamilies,
  inPeriod: (inv: Pick<Invoice, 'billingPeriod' | 'issuedDate'>) => boolean,
): UnbilledChild[] {
  const billed = new Map<string, Set<string>>();
  for (const inv of invoices) {
    if (inv.status === 'cancelled' || !inPeriod(inv)) continue;
    const ids = billed.get(inv.studentId) ?? new Set<string>();
    for (const line of inv.lineItems ?? []) ids.add(line.feeStructureId);
    billed.set(inv.studentId, ids);
  }
  const out: UnbilledChild[] = [];
  for (const s of students) {
    const ids = billed.get(s.studentId);
    const missing = s.fees.filter((fee) => ![...feeFamilyOf(fee.feeStructureId, families)].some((id) => ids?.has(id)));
    if (missing.length === 0) continue;
    const fees = missing.map((fee) => ({ feeStructureId: fee.feeStructureId, name: fee.name, estimatedAmount: estimatedFeeAmount(fee) }));
    out.push({
      studentId: s.studentId,
      studentName: s.studentName,
      ...(s.gradeLevel ? { gradeLevel: s.gradeLevel } : {}),
      fees,
      estimatedAmount: fromPaisa(fees.reduce((n, f) => n + toPaisa(f.estimatedAmount), 0)),
    });
  }
  return out.sort((a, b) => a.studentName.localeCompare(b.studentName));
}
