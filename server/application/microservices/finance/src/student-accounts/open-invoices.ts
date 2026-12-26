import { addMoney } from '../common/utils/money';
import { daysBetween } from '../common/utils/school-days';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';

/** Open invoices still owing money: GSI1SK is `INVOICE#{status}#{dueDate}` and follows every status change. */
const OPEN_STATUSES = ['issued', 'partially_paid', 'overdue'] as const;
const PAGE_SIZE = 1000;
/** Per read: 20 pages of 1,000 open invoices. Past that the figures are left out, not reported short. */
const MAX_PAGES = 20;
const PROJECTION_NAMES = {
  '#studentId': 'studentId',
  '#schoolId': 'schoolId',
  '#status': 'status',
  '#amountDue': 'amountDue',
  '#dueDate': 'dueDate',
};

export type OpenInvoiceRow = Pick<InvoiceEntity, 'studentId' | 'schoolId' | 'status' | 'amountDue' | 'dueDate'>;

export interface OpenInvoiceTotals {
  /** Σ amountDue of the open invoices that fell due before today (school day). */
  overdueAmount: number;
  openInvoiceCount: number;
  /** Earliest dueDate among those invoices. */
  oldestDueDate?: string;
  /** Calendar days from `oldestDueDate` to today, never below 0. */
  daysLate?: number;
}

/** Per student, the school's open invoices that still owe money and the part of it past due on `today`. */
export function openInvoiceTotals(rows: OpenInvoiceRow[], schoolId: string, today: string): Map<string, OpenInvoiceTotals> {
  const totals = new Map<string, OpenInvoiceTotals>();
  for (const inv of rows) {
    if (inv.schoolId !== schoolId || !(OPEN_STATUSES as readonly string[]).includes(inv.status) || !(inv.amountDue > 0)) continue;
    const t = totals.get(inv.studentId) ?? { overdueAmount: 0, openInvoiceCount: 0 };
    t.openInvoiceCount++;
    const due = inv.dueDate?.slice(0, 10);
    if (due && due < today) t.overdueAmount = addMoney(t.overdueAmount, inv.amountDue);
    if (due && /^\d{4}-\d{2}-\d{2}$/.test(due) && (!t.oldestDueDate || due < t.oldestDueDate)) {
      t.oldestDueDate = due;
      t.daysLate = Math.max(0, daysBetween(due, today));
    }
    totals.set(inv.studentId, t);
  }
  return totals;
}

type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

async function readAll(
  ddb: DynamoDBClientService,
  client: Client,
  index: string,
  pk: string,
  skPrefix: string,
  names: Record<string, string> = PROJECTION_NAMES,
): Promise<OpenInvoiceRow[] | undefined> {
  const rows: OpenInvoiceRow[] = [];
  let cursor: ReturnType<typeof decodeCursor>;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await ddb.queryGSI<OpenInvoiceRow>(
      client, index, pk, skPrefix, 'begins_with', undefined, undefined, names, PAGE_SIZE, true, cursor, undefined, Object.keys(names).join(', '),
    );
    rows.push(...result.items);
    if (!result.lastEvaluatedKey) return rows;
    cursor = decodeCursor(result.lastEvaluatedKey);
  }
  return undefined;
}

/**
 * The open invoices behind a page of accounts: one student's invoices when
 * the page is one keyed account, otherwise the school's open invoices by
 * status prefix. A fixed number of queries per page, never one per account.
 * Undefined when a read hits its page ceiling.
 */
export async function readOpenInvoices(
  ddb: DynamoDBClientService,
  client: Client,
  context: RequestContext,
  schoolId: string,
  studentId?: string,
): Promise<OpenInvoiceRow[] | undefined> {
  if (studentId) return readAll(ddb, client, 'GSI2', GSIKeyBuilder.studentScope(context.tenantId, studentId), 'INVOICE#');
  const pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
  const reads = await Promise.all(OPEN_STATUSES.map((status) => readAll(ddb, client, 'GSI1', pk, `INVOICE#${status}#`)));
  return reads.some((r) => r === undefined) ? undefined : reads.flat() as OpenInvoiceRow[];
}

export type StudentBillRow = OpenInvoiceRow & Pick<InvoiceEntity, 'billingPeriodRange'>;

/** Every bill of one student at one school, in every status. Undefined at the page ceiling. */
export async function readStudentBills(
  ddb: DynamoDBClientService,
  client: Client,
  context: RequestContext,
  schoolId: string,
  studentId: string,
): Promise<StudentBillRow[] | undefined> {
  const rows: StudentBillRow[] | undefined = await readAll(
    ddb, client, 'GSI2', GSIKeyBuilder.studentScope(context.tenantId, studentId), 'INVOICE#',
    { ...PROJECTION_NAMES, '#billingPeriodRange': 'billingPeriodRange' },
  );
  return rows?.filter((r) => r.schoolId === schoolId);
}
