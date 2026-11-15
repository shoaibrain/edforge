import type { PaymentTarget } from '@aibrains/shared-types';
import type { PaymentApplication } from '../common/entities/payment.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';

/** A payment entity or its response DTO: only these fields are read. */
export interface PaymentForTargets {
  invoiceId?: string | null;
  studentId?: string | null;
  amount: number;
  applications?: PaymentApplication[];
}

export interface PaymentTargetLoaders {
  /** The invoices that exist, in any order. One batched read. */
  getInvoices(invoiceIds: string[]): Promise<InvoiceEntity[]>;
  /** The billing accounts that exist for these students, in any order. One batched read. */
  getAccounts(studentIds: string[]): Promise<BillingAccountEntity[]>;
}

export interface ResolvedPaymentTargets {
  /**
   * Per payment, in input order: what it went to, in application order.
   * Undefined when a referenced invoice is missing, or the payment records
   * nothing it went to.
   */
  targets: (PaymentTarget[] | undefined)[];
  /** Every invoice loaded, by id. */
  invoices: Map<string, InvoiceEntity>;
}

type InvoiceLeg = { invoiceId: string; amount: number };
type OpeningLeg = { studentId?: string; amount: number };

function legsOf(payment: PaymentForTargets): { invoiceLegs: InvoiceLeg[]; openingLegs: OpeningLeg[]; order: ('i' | 'o')[] } {
  const apps = payment.applications ?? [];
  if (apps.length === 0) {
    // A pre-allocation row went wholly to its invoice.
    return payment.invoiceId
      ? { invoiceLegs: [{ invoiceId: payment.invoiceId, amount: payment.amount }], openingLegs: [], order: ['i'] }
      : { invoiceLegs: [], openingLegs: [], order: [] };
  }
  const invoiceLegs: InvoiceLeg[] = [];
  const openingLegs: OpeningLeg[] = [];
  const order: ('i' | 'o')[] = [];
  for (const a of apps) {
    if (a.targetType === 'invoice') {
      invoiceLegs.push({ invoiceId: a.invoiceId, amount: a.amount });
      order.push('i');
    } else {
      openingLegs.push({ studentId: a.studentId, amount: a.amount });
      order.push('o');
    }
  }
  return { invoiceLegs, openingLegs, order };
}

/**
 * Resolves what each payment went to, for display, with at most one batched
 * invoice read and one batched account read for the whole page.
 *
 * A previous-balance leg with no student of its own belongs to the payment's
 * student, which for a one-invoice payment is that invoice's student.
 */
export async function resolvePaymentTargets(
  payments: readonly PaymentForTargets[],
  loaders: PaymentTargetLoaders,
): Promise<ResolvedPaymentTargets> {
  const legs = payments.map(legsOf);

  const invoiceIds = [...new Set(legs.flatMap(l => l.invoiceLegs.map(i => i.invoiceId)))];
  const invoiceRows = invoiceIds.length > 0 ? await loaders.getInvoices(invoiceIds) : [];
  const invoices = new Map(invoiceRows.map(inv => [inv.invoiceId, inv]));

  const openingStudentIds = legs.map((l, i) => {
    const payment = payments[i];
    const sole = l.invoiceLegs.length === 1 ? invoices.get(l.invoiceLegs[0].invoiceId) : undefined;
    return l.openingLegs.map(o => o.studentId ?? payment.studentId ?? sole?.studentId ?? undefined);
  });
  const accountStudentIds = [
    ...new Set(openingStudentIds.flat().filter((id): id is string => !!id)),
  ];
  const accountRows = accountStudentIds.length > 0 ? await loaders.getAccounts(accountStudentIds) : [];
  const accounts = new Map(accountRows.map(a => [a.studentId, a]));

  const targets = legs.map((l, i): PaymentTarget[] | undefined => {
    if (l.order.length === 0) return undefined;
    if (l.invoiceLegs.some(leg => !invoices.has(leg.invoiceId))) return undefined;
    // A student with an invoice on this payment is named as on that invoice,
    // as the receipt names them.
    const invoiceNameByStudent = new Map(
      l.invoiceLegs.map(leg => invoices.get(leg.invoiceId)!).map(inv => [inv.studentId, inv.studentName]),
    );
    const out: PaymentTarget[] = [];
    let nextInvoice = 0;
    let nextOpening = 0;
    for (const kind of l.order) {
      if (kind === 'i') {
        const leg = l.invoiceLegs[nextInvoice++];
        const inv = invoices.get(leg.invoiceId)!;
        out.push({
          kind: 'invoice',
          invoiceId: inv.invoiceId,
          invoiceNumber: inv.invoiceNumber,
          studentId: inv.studentId,
          studentName: inv.studentName ?? '',
          amount: leg.amount,
        });
      } else {
        const studentId = openingStudentIds[i][nextOpening];
        const leg = l.openingLegs[nextOpening++];
        if (!studentId) return undefined;
        const account = accounts.get(studentId);
        out.push({
          kind: 'previous_balance',
          studentId,
          studentName: invoiceNameByStudent.get(studentId) || account?.studentName || '',
          ...(account?.openingBalanceAsOf ? { asOf: account.openingBalanceAsOf } : {}),
          amount: leg.amount,
        });
      }
    }
    return out;
  });

  return { targets, invoices };
}

/** The scalar display fields every payment response carries, from its targets. */
export function targetSummary(targets: readonly PaymentTarget[]): {
  studentId?: string;
  studentName?: string;
  invoiceNumber: string | null;
} {
  const studentIds = [...new Set(targets.map(t => t.studentId))];
  const names = [...new Set(targets.map(t => t.studentName))].filter(Boolean);
  const invoiceNumbers = [
    ...new Set(targets.flatMap(t => (t.kind === 'invoice' ? [t.invoiceNumber] : []))),
  ];
  return {
    ...(studentIds.length === 1 ? { studentId: studentIds[0] } : {}),
    ...(names.length > 0 ? { studentName: names.join(', ') } : {}),
    invoiceNumber: invoiceNumbers.length === 1 ? invoiceNumbers[0] : null,
  };
}
