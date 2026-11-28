import type { PaymentApplication } from '../common/entities/payment.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import { resolvePaymentTargets } from './payment-targets';

export interface ReceiptInvoiceRow {
  invoiceId: string;
  invoiceNumber: string;
  studentName: string;
  amount: number;
}

export interface ReceiptPreviousBalanceRow {
  /** Empty when the student could not be named; the row still shows the amount. */
  studentName: string;
  amount: number;
}

/**
 * What a receipt is drawn from.
 *
 * A payment that went wholly to ONE invoice is a receipt FOR that invoice: its
 * line items and totals are the invoice's. Any other payment (several
 * invoices, a previous balance, or both) is a receipt of an ALLOCATION: one
 * row per thing the money went to. That includes one invoice plus a previous
 * balance: the invoice's own lines would say nothing about the rest.
 */
export type ReceiptSources =
  | { kind: 'invoice'; invoice: InvoiceEntity; studentIds: string[] }
  | {
      kind: 'allocation';
      /** First target invoice, when there is one: school/year context only. */
      invoice?: InvoiceEntity;
      invoiceRows: ReceiptInvoiceRow[];
      previousBalanceRows: ReceiptPreviousBalanceRow[];
      /** Every student the payment touched, invoices first. Ownership checks use all of them. */
      studentIds: string[];
      studentNames: string[];
    };

export interface ReceiptSourceLoaders {
  /** The invoices, in the order asked for. Rejects if any is missing. */
  getInvoices(invoiceIds: string[]): Promise<InvoiceEntity[]>;
  /** The billing account's student name, or null when the account is gone. */
  getAccountStudentName(studentId: string): Promise<string | null>;
}

/** A payment entity or its response DTO: only these fields are read. */
interface PaymentForReceipt {
  invoiceId?: string | null;
  amount?: number;
  applications?: PaymentApplication[];
  studentId?: string | null;
}

export async function loadReceiptSources(
  payment: PaymentForReceipt,
  loaders: ReceiptSourceLoaders,
): Promise<ReceiptSources> {
  if (!receiptIsAllocation(payment)) {
    const [invoice] = await loaders.getInvoices([payment.invoiceId!]);
    return { kind: 'invoice', invoice, studentIds: [invoice.studentId] };
  }

  const { targets: [targets], invoices } = await resolvePaymentTargets(
    [{ ...payment, amount: payment.amount ?? 0 }],
    {
      getInvoices: loaders.getInvoices,
      getAccounts: async (studentIds) => {
        const names = await Promise.all(studentIds.map(id => loaders.getAccountStudentName(id)));
        return studentIds.flatMap((studentId, i) =>
          names[i] === null ? [] : [{ studentId, studentName: names[i] } as BillingAccountEntity]);
      },
    },
  );
  if (!targets) {
    throw new Error('Payment records nothing it was applied to, so it has no receipt to draw.');
  }

  const invoiceRows: ReceiptInvoiceRow[] = targets.flatMap(t =>
    t.kind === 'invoice'
      ? [{ invoiceId: t.invoiceId, invoiceNumber: t.invoiceNumber, studentName: t.studentName, amount: t.amount }]
      : []);
  const previousBalanceRows: ReceiptPreviousBalanceRow[] = targets.flatMap(t =>
    t.kind === 'previous_balance' ? [{ studentName: t.studentName, amount: t.amount }] : []);
  const invoiceTargets = targets.filter(t => t.kind === 'invoice');
  const previousTargets = targets.filter(t => t.kind === 'previous_balance');
  const studentIds = [...new Set([...invoiceTargets, ...previousTargets].map(t => t.studentId))];
  const studentNames = [...new Set([...invoiceRows, ...previousBalanceRows].map(r => r.studentName))].filter(Boolean);
  const firstInvoice = invoiceRows.length > 0 ? invoices.get(invoiceRows[0].invoiceId) : undefined;

  return { kind: 'allocation', invoice: firstInvoice, invoiceRows, previousBalanceRows, studentIds, studentNames };
}

/**
 * The receipt's "against invoice" value, the same on the JSON and the PDF:
 * the one invoice's number, "N invoices", or the previous-balance label.
 */
export function receiptInvoiceLabel(invoiceRows: readonly ReceiptInvoiceRow[], locale: string): string {
  if (invoiceRows.length === 1) return invoiceRows[0].invoiceNumber;
  if (invoiceRows.length > 1) return `${invoiceRows.length} invoices`;
  return previousBalanceLabel(locale);
}

/**
 * True when the receipt must list what the money went to, because the
 * payment's single invoice (if it has one) does not account for all of it.
 */
export function receiptIsAllocation(payment: Pick<PaymentForReceipt, 'invoiceId' | 'applications'>): boolean {
  return !payment.invoiceId || (payment.applications ?? []).some(a => a.targetType === 'opening_balance');
}

/** The receipt's line description for a previous-dues row, in the receipt's primary language (#1499). */
export function previousBalanceLabel(locale: string): string {
  return locale.toLowerCase().startsWith('ne') ? 'अघिल्लो बक्यौता' : 'Previous dues';
}
