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
import { YEAR_DUES_MAX_LIMIT, yearDuesQuerySchema, type YearDuesProposal, type YearDuesQuery, type YearDuesStudent } from '@aibrains/shared-types';
import { addMoney, cmpMoney } from '../common/utils/money';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import { sameYear } from '../fee-structures/fee-billable';

const OPEN_STATUSES = ['issued', 'partially_paid', 'overdue'] as const;
const PAGE_SIZE = 1000;
const MAX_PAGES = 20;
const PROJECTION = '#invoiceId, #invoiceNumber, #studentId, #studentName, #schoolId, #status, #amountDue, #dueDate, #academicYear, #academicYearId';
const PROJECTION_NAMES = Object.fromEntries(PROJECTION.split(', ').map((p) => [p, p.slice(1)]));

type OpenRow = Pick<InvoiceEntity,
  'invoiceId' | 'invoiceNumber' | 'studentId' | 'studentName' | 'schoolId' | 'status' | 'amountDue' | 'dueDate' | 'academicYear' | 'academicYearId'>;

const QUERY_ERRORS: Record<string, { code: string; message: string }> = {
  academicYear: { code: 'YEAR_DUES_YEAR_REQUIRED', message: 'academicYear (the year being closed) is required.' },
  academicYearId: { code: 'YEAR_DUES_BAD_YEAR_ID', message: 'academicYearId must be a UUID.' },
  limit: { code: 'YEAR_DUES_BAD_LIMIT', message: `limit must be 1 to ${YEAR_DUES_MAX_LIMIT}.` },
  cursor: { code: 'YEAR_DUES_BAD_CURSOR', message: 'cursor is not valid.' },
};

export function parseYearDuesQuery(query: Record<string, unknown>): YearDuesQuery {
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const raw = Object.fromEntries(Object.keys(QUERY_ERRORS).map((k) => [k, text(query[k])]).filter(([, v]) => v !== undefined));
  const parsed = yearDuesQuerySchema.safeParse(raw);
  if (!parsed.success) {
    throw new BadRequestException(QUERY_ERRORS[String(parsed.error.issues[0]?.path[0])] ?? QUERY_ERRORS.academicYear);
  }
  return parsed.data;
}

/** Per student, open invoices split into the closing year and the rest; most owed on the closing year first. */
export function groupYearDues(
  rows: OpenRow[],
  schoolId: string,
  q: Pick<YearDuesQuery, 'academicYear' | 'academicYearId'>,
  /** Names the year's fees carry from before a rename. */
  earlierNames: readonly string[] = [],
): YearDuesStudent[] {
  const byStudent = new Map<string, YearDuesStudent>();
  // A bill's own year id decides; only a bill without one goes by its label.
  const inYear = ({ academicYear: stored, academicYearId }: OpenRow) =>
    academicYearId && q.academicYearId
      ? academicYearId === q.academicYearId
      : !!stored && ([q.academicYear, ...earlierNames].some((n) => sameYear(stored, n)) || (!!q.academicYearId && stored === q.academicYearId));
  for (const r of rows) {
    if (r.schoolId !== schoolId || !(OPEN_STATUSES as readonly string[]).includes(r.status) || !(r.amountDue > 0)) continue;
    const s = byStudent.get(r.studentId) ?? { studentId: r.studentId, yearDue: 0, otherYearsDue: 0, invoices: [] };
    if (!s.studentName && r.studentName) s.studentName = r.studentName;
    if (inYear(r)) {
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

async function feeYearNames(ddb: DynamoDBClientService, client: Client, pk: string, yearId: string): Promise<string[]> {
  const names = new Set<string>();
  let cursor: ReturnType<typeof decodeCursor>;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await ddb.queryGSI<{ academicYear?: string }>(
      client, 'GSI1', pk, 'FEE_STRUCTURE', 'begins_with', 'academicYearId = :academicYearId', { ':academicYearId': yearId }, undefined, PAGE_SIZE, true, cursor,
    );
    for (const fee of result.items) if (fee.academicYear) names.add(fee.academicYear);
    if (!result.lastEvaluatedKey) break;
    cursor = decodeCursor(result.lastEvaluatedKey);
  }
  return [...names];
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
  const all = groupYearDues(rows, schoolId, q, q.academicYearId ? await feeYearNames(ddb, client, pk, q.academicYearId) : []);
  const start = q.cursor ? Number(q.cursor) : 0;
  const limit = q.limit ?? 100;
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
