/**
 * Year rollover, dues step (#1944 ROLL-3): what each student still owes on the
 * year being closed, for the accountant to review. Read-only.
 *
 * A billing account runs across years and an unpaid invoice stays open on it,
 * so the money already follows the student into the new year: the next
 * invoice prints it as balance brought forward and payments settle it oldest
 * first. Carrying it again as a new charge would bill it twice, so this step
 * proposes and never writes. The accountant confirms by reporting the run's
 * `dues` step as done; that run record is the once-only marker.
 */
import { BadRequestException } from '@nestjs/common';
import { addMoney, cmpMoney } from '../common/utils/money';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import { sameYear } from '../fee-structures/fee-billable';

const OPEN_STATUSES = ['issued', 'partially_paid', 'overdue'] as const;
const PAGE_SIZE = 1000;
const MAX_PAGES = 20;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const PROJECTION = '#invoiceId, #invoiceNumber, #studentId, #studentName, #schoolId, #status, #amountDue, #dueDate, #academicYear';
const PROJECTION_NAMES = Object.fromEntries(PROJECTION.split(', ').map((p) => [p, p.slice(1)]));

type OpenRow = Pick<InvoiceEntity,
  'invoiceId' | 'invoiceNumber' | 'studentId' | 'studentName' | 'schoolId' | 'status' | 'amountDue' | 'dueDate' | 'academicYear'>;

export interface YearDuesStudent {
  studentId: string;
  studentName?: string;
  /** Unpaid on invoices of the year being closed. */
  yearDue: number;
  /** Unpaid on invoices of other years, already owed before this one. */
  otherYearsDue: number;
  invoices: Array<{ invoiceId: string; invoiceNumber: string; dueDate?: string; amountDue: number; status: string }>;
}

export interface YearDuesProposal {
  academicYear: string;
  writes: 'none';
  totals: { students: number; yearDue: number; otherYearsDue: number; invoices: number };
  items: YearDuesStudent[];
  nextCursor?: string;
}

export interface YearDuesQuery {
  academicYear: string;
  academicYearId?: string;
  limit?: number;
  cursor?: string;
}

export function parseYearDuesQuery(query: Record<string, unknown>): YearDuesQuery {
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const academicYear = text(query.academicYear);
  if (!academicYear || academicYear.length > 40) {
    throw new BadRequestException({ code: 'YEAR_DUES_YEAR_REQUIRED', message: 'academicYear (the year being closed) is required.' });
  }
  const academicYearId = text(query.academicYearId);
  if (academicYearId && !/^[0-9a-f-]{36}$/i.test(academicYearId)) {
    throw new BadRequestException({ code: 'YEAR_DUES_BAD_YEAR_ID', message: 'academicYearId must be a UUID.' });
  }
  const rawLimit = text(query.limit);
  const limit = rawLimit === undefined ? DEFAULT_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new BadRequestException({ code: 'YEAR_DUES_BAD_LIMIT', message: `limit must be 1 to ${MAX_LIMIT}.` });
  }
  const cursor = text(query.cursor);
  if (cursor && !/^\d{1,6}$/.test(cursor)) {
    throw new BadRequestException({ code: 'YEAR_DUES_BAD_CURSOR', message: 'cursor is not valid.' });
  }
  return { academicYear, ...(academicYearId ? { academicYearId } : {}), limit, ...(cursor ? { cursor } : {}) };
}

/** Per student, open invoices split into the closing year and the rest; most owed on the closing year first. */
export function groupYearDues(rows: OpenRow[], schoolId: string, q: Pick<YearDuesQuery, 'academicYear' | 'academicYearId'>): YearDuesStudent[] {
  const byStudent = new Map<string, YearDuesStudent>();
  const inYear = (stored?: string) =>
    !!stored && (sameYear(stored, q.academicYear) || (!!q.academicYearId && stored === q.academicYearId));
  for (const r of rows) {
    if (r.schoolId !== schoolId || !(OPEN_STATUSES as readonly string[]).includes(r.status) || !(r.amountDue > 0)) continue;
    const s = byStudent.get(r.studentId) ?? { studentId: r.studentId, yearDue: 0, otherYearsDue: 0, invoices: [] };
    if (!s.studentName && r.studentName) s.studentName = r.studentName;
    if (inYear(r.academicYear)) {
      s.yearDue = addMoney(s.yearDue, r.amountDue);
      s.invoices.push({ invoiceId: r.invoiceId, invoiceNumber: r.invoiceNumber, ...(r.dueDate ? { dueDate: r.dueDate.slice(0, 10) } : {}), amountDue: r.amountDue, status: r.status });
    } else {
      s.otherYearsDue = addMoney(s.otherYearsDue, r.amountDue);
    }
    byStudent.set(r.studentId, s);
  }
  return [...byStudent.values()]
    .filter((s) => s.yearDue > 0)
    .map((s) => ({ ...s, invoices: s.invoices.sort((a, b) => (a.dueDate ?? '').localeCompare(b.dueDate ?? '')) }))
    .sort((a, b) => cmpMoney(b.yearDue, a.yearDue) || a.studentId.localeCompare(b.studentId));
}

type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

async function readStatus(ddb: DynamoDBClientService, client: Client, pk: string, status: string): Promise<OpenRow[]> {
  const rows: OpenRow[] = [];
  let cursor: ReturnType<typeof decodeCursor>;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await ddb.queryGSI<OpenRow>(
      client, 'GSI1', pk, `INVOICE#${status}#`, 'begins_with', undefined, undefined, PROJECTION_NAMES, PAGE_SIZE, true, cursor, undefined, PROJECTION,
    );
    rows.push(...result.items);
    if (!result.lastEvaluatedKey) return rows;
    cursor = decodeCursor(result.lastEvaluatedKey);
  }
  throw new BadRequestException({
    code: 'YEAR_DUES_TOO_MANY_OPEN_INVOICES',
    message: `More than ${PAGE_SIZE * MAX_PAGES} ${status} invoices; the figures would be short, so none are given.`,
  });
}

export async function yearDuesProposal(
  ddb: DynamoDBClientService,
  context: RequestContext,
  schoolId: string,
  q: YearDuesQuery,
): Promise<YearDuesProposal> {
  const client = await ddb.getClient(context.tenantId, context.jwtToken);
  const pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
  const rows = (await Promise.all(OPEN_STATUSES.map((s) => readStatus(ddb, client, pk, s)))).flat();
  const all = groupYearDues(rows, schoolId, q);
  const start = q.cursor ? Number(q.cursor) : 0;
  const limit = q.limit ?? DEFAULT_LIMIT;
  const items = all.slice(start, start + limit);
  return {
    academicYear: q.academicYear,
    writes: 'none',
    totals: {
      students: all.length,
      yearDue: all.reduce((t, s) => addMoney(t, s.yearDue), 0),
      otherYearsDue: all.reduce((t, s) => addMoney(t, s.otherYearsDue), 0),
      invoices: all.reduce((t, s) => t + s.invoices.length, 0),
    },
    items,
    ...(start + limit < all.length ? { nextCursor: String(start + limit) } : {}),
  };
}
