import { createHash } from 'crypto';
import { toPaisa } from '../common/utils/money';
import { addDays, daysBetween } from '../common/utils/school-days';
import type { FeeReminderBill } from '../common/entities/collection-note.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';

/** Bills that still owe money; a draft was never sent to the family. */
const OPEN_STATUSES: ReadonlySet<string> = new Set(['issued', 'partially_paid', 'overdue']);
/** The in-app message names at most this many bills; the total always covers all of them. */
export const FEE_REMINDER_MAX_BILLS = 10;

export type ReminderInvoiceRow = Pick<InvoiceEntity, 'invoiceId' | 'invoiceNumber' | 'schoolId' | 'status' | 'amountDue' | 'dueDate' | 'currency'>;

/** The same (tenant, school, account, key) always names the same note, so a repeat finds the first send. */
export function reminderNoteId(tenantId: string, schoolId: string, studentId: string, idempotencyKey: string): string {
  const h = createHash('sha256').update(`fee-reminder\u0000${tenantId}\u0000${schoolId}\u0000${studentId}\u0000${idempotencyKey}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The account's bills at this school that are due or late on `today`, oldest due first, with the total owed in whole paisa. */
export function billsOf(rows: readonly ReminderInvoiceRow[], schoolId: string, today: string): { bills: FeeReminderBill[]; totalPaisa: number; currency?: string } {
  const open = rows
    .filter((r) => r.schoolId === schoolId && OPEN_STATUSES.has(r.status) && r.amountDue > 0 && (r.dueDate?.slice(0, 10) ?? today) <= today)
    .sort((a, b) => (a.dueDate ?? '').localeCompare(b.dueDate ?? '') || a.invoiceNumber.localeCompare(b.invoiceNumber));
  const bills = open.map((r) => ({
    invoiceId: r.invoiceId,
    invoiceNumber: r.invoiceNumber,
    amountDuePaisa: toPaisa(r.amountDue),
    ...(r.dueDate ? { dueDate: r.dueDate.slice(0, 10) } : {}),
  }));
  return { bills, totalPaisa: bills.reduce((s, b) => s + b.amountDuePaisa, 0), ...(open[0]?.currency ? { currency: open[0].currency } : {}) };
}

/** The first school day a new reminder may go, when the last one is under `quietDays` old; undefined when it may go today. */
export function nextAllowedOn(lastSentDay: string | undefined, today: string, quietDays: number): string | undefined {
  if (!lastSentDay) return undefined;
  const since = daysBetween(lastSentDay, today);
  if (Number.isNaN(since) || since < 0 || since >= quietDays) return undefined;
  return addDays(lastSentDay, quietDays);
}
