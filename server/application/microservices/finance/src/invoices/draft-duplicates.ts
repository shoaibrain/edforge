import type { InvoiceStatus } from '@aibrains/shared-types';
import { fromPaisa } from '../common/utils/money';
import type { BilledTwiceCopy, BilledTwiceGroup, BilledTwiceInvoice } from './billed-twice';

export interface DraftDuplicateInvoiceRef {
  invoiceId: string;
  invoiceNumber: string;
  status: InvoiceStatus;
  amount: number;
}

export interface DraftDuplicateItem {
  studentId: string;
  studentName: string;
  familyId?: string;
  feeStructureId: string;
  feeName: string;
  reason: 'same_period' | 'one_time_repeat';
  billingPeriod?: string;
  /** The run's drafts that would charge the fee again. */
  draftInvoices: DraftDuplicateInvoiceRef[];
  /** The other live invoices carrying the fee, the kept one included. */
  clashingInvoices: DraftDuplicateInvoiceRef[];
  keepInvoiceId: string;
  extraAmount: number;
}

export interface DraftDuplicatesSummary {
  studentCount: number;
  familyCount: number;
  pairCount: number;
  extraAmount: number;
  items: DraftDuplicateItem[];
}

const ref = (c: BilledTwiceCopy): DraftDuplicateInvoiceRef => ({
  invoiceId: c.invoice.invoiceId,
  invoiceNumber: c.invoice.invoiceNumber,
  status: c.invoice.status,
  amount: fromPaisa(c.amountMinor),
});

/**
 * The billed-twice groups seen from one run of drafts. Against any other
 * live invoice (issued, paid, or another run's draft) every run draft in the
 * group is extra: issuing it charges again. A group of run drafts alone
 * keeps the rule's choice and the rest are extra. Groups without a run
 * draft are the issued-bill report's, not the run's.
 */
export function draftRunDuplicates<I extends BilledTwiceInvoice>(
  groups: ReadonlyArray<BilledTwiceGroup<I>>,
  runInvoiceIds: ReadonlySet<string>,
  feeNameOf: (feeKey: string) => string,
  familyOf: (studentId: string) => string | undefined,
): DraftDuplicatesSummary {
  const items: DraftDuplicateItem[] = [];
  let totalMinor = 0;
  const students = new Set<string>();
  const families = new Set<string>();
  for (const g of groups) {
    const inRun = g.copies.filter((c) => runInvoiceIds.has(c.invoice.invoiceId));
    if (!inRun.length) continue;
    const others = g.copies.filter((c) => !runInvoiceIds.has(c.invoice.invoiceId));
    const keep = others.length ? (others.includes(g.keep) ? g.keep : others[0]) : g.keep;
    const extras = others.length ? inRun : inRun.filter((c) => c !== keep);
    const extraMinor = extras.reduce((n, c) => n + c.amountMinor, 0);
    totalMinor += extraMinor;
    const familyId = familyOf(g.studentId);
    students.add(g.studentId);
    families.add(familyId ?? `student:${g.studentId}`);
    const period = g.copies.find((c) => c.invoice.billingPeriod)?.invoice.billingPeriod;
    items.push({
      studentId: g.studentId,
      studentName: g.copies.find((c) => c.invoice.studentName)?.invoice.studentName ?? '',
      ...(familyId ? { familyId } : {}),
      feeStructureId: g.feeKey,
      feeName: feeNameOf(g.feeKey),
      reason: g.reason,
      ...(g.reason === 'same_period' && period ? { billingPeriod: period } : {}),
      draftInvoices: extras.map(ref),
      clashingInvoices: g.copies.filter((c) => !extras.includes(c)).map(ref),
      keepInvoiceId: keep.invoice.invoiceId,
      extraAmount: fromPaisa(extraMinor),
    });
  }
  items.sort((a, b) => a.studentName.localeCompare(b.studentName) || a.feeName.localeCompare(b.feeName) || a.studentId.localeCompare(b.studentId));
  return { studentCount: students.size, familyCount: families.size, pairCount: items.length, extraAmount: fromPaisa(totalMinor), items };
}
