import type { PaymentApplication } from '../common/entities/payment.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';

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

  const applications: PaymentApplication[] = payment.applications ?? [];
  const invoiceApps = applications.filter(
    (a): a is Extract<PaymentApplication, { targetType: 'invoice' }> => a.targetType === 'invoice',
  );
  const targets = invoiceApps.length > 0 ? await loaders.getInvoices(invoiceApps.map(a => a.invoiceId)) : [];
  const invoiceRows = invoiceApps.map((a, i) => ({
    invoiceId: a.invoiceId,
    invoiceNumber: targets[i].invoiceNumber,
    studentName: targets[i].studentName,
    amount: a.amount,
  }));

  const nameByStudentId = new Map(targets.map(t => [t.studentId, t.studentName]));
  const previousBalanceStudentIds: string[] = [];
  const previousBalanceRows: ReceiptPreviousBalanceRow[] = [];
  for (const app of applications) {
    if (app.targetType !== 'opening_balance') continue;
    // A leg with no student of its own belongs to the payment's student,
    // which for a one-invoice payment is that invoice's student.
    const studentId =
      app.studentId ?? payment.studentId ?? (targets.length === 1 ? targets[0].studentId : undefined);
    let studentName = '';
    if (studentId) {
      previousBalanceStudentIds.push(studentId);
      studentName = nameByStudentId.get(studentId) ?? (await loaders.getAccountStudentName(studentId)) ?? '';
      nameByStudentId.set(studentId, studentName);
    }
    previousBalanceRows.push({ studentName, amount: app.amount });
  }

  if (invoiceRows.length === 0 && previousBalanceRows.length === 0) {
    throw new Error('Payment records nothing it was applied to, so it has no receipt to draw.');
  }

  const studentIds = [...new Set([...targets.map(t => t.studentId), ...previousBalanceStudentIds])];
  const studentNames = [
    ...new Set([...invoiceRows.map(r => r.studentName), ...previousBalanceRows.map(r => r.studentName)]),
  ].filter(Boolean);

  return { kind: 'allocation', invoice: targets[0], invoiceRows, previousBalanceRows, studentIds, studentNames };
}

/**
 * True when the receipt must list what the money went to, because the
 * payment's single invoice (if it has one) does not account for all of it.
 */
export function receiptIsAllocation(payment: Pick<PaymentForReceipt, 'invoiceId' | 'applications'>): boolean {
  return !payment.invoiceId || (payment.applications ?? []).some(a => a.targetType === 'opening_balance');
}

/** The receipt's line description for a previous-balance row, in the receipt's primary language. */
export function previousBalanceLabel(locale: string): string {
  return locale.toLowerCase().startsWith('ne') ? 'अघिल्लो बाँकी' : 'Previous balance';
}
