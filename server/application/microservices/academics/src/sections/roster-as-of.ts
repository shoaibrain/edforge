/**
 * #1664 / #1665 — whether a student-section association covers a date, for a
 * roll call taken on that date (a backdated roll must not use today's
 * roster).
 *
 * - It starts on `beginDate` (set by a move) or the day it was written.
 * - An active association has no end.
 * - An ended one covers its `endDate`, the last day in the classroom,
 *   inclusive. A move sets the old association's `endDate` and the new one's
 *   `beginDate` to the same day; that day belongs to the new classroom, so a
 *   moved association's `endDate` is exclusive.
 * - A legacy ended row with no `endDate` ends before the day it was dropped.
 * - One the student left the school before joining (`endedBeforeBegin`)
 *   covers no date.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import { GSIKeyBuilder } from '../common/entities/base.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';

type Association = Pick<SectionEnrollment, 'enrolledAt' | 'beginDate' | 'endDate' | 'droppedAt' | 'dropReason' | 'endedBeforeBegin'> & { isActive: unknown };

export function associationCoversDate(a: Association, date: string): boolean {
  if (a.endedBeforeBegin) return false;
  const began = (a.beginDate ?? a.enrolledAt)?.slice(0, 10);
  if (began && date < began) return false;
  if (a.isActive === true || a.isActive === 'true') return true;
  if (a.endDate) return a.dropReason === 'moved' ? date < a.endDate : date <= a.endDate;
  const dropped = a.droppedAt?.slice(0, 10);
  return !!dropped && date < dropped;
}

const OPEN_STATUSES: ReadonlySet<string> = new Set(['enrolled', 'active', 'suspended']);

/**
 * #1724 / #1655 — whether a school enrolment counts on a date. It starts on
 * its entry date. An open one has no end; an exited one covers its
 * exitWithdrawDate, the last day of enrolment, inclusive (the CEDS "last date
 * enrolled" convention, matching the classroom association above). A pending
 * or provisional enrolment never counts.
 */
export function enrollmentCoversDate(
  e: { status?: string; isActive?: unknown; entryDate?: string; enrollmentDate?: string; startDate?: string; exitWithdrawDate?: string; withdrawalDate?: string; endDate?: string },
  date: string,
): boolean {
  if (e.isActive === false || e.status === 'pending' || e.status === 'provisional') return false;
  const start = (e.entryDate ?? e.enrollmentDate ?? e.startDate)?.slice(0, 10);
  if (start && date < start) return false;
  if (OPEN_STATUSES.has(e.status ?? '')) return true;
  const end = (e.exitWithdrawDate ?? e.withdrawalDate ?? e.endDate)?.slice(0, 10);
  return !!end && date <= end;
}

/**
 * #1664: the classroom's roster on a date, from every association page,
 * ended ones included, each judged by `associationCoversDate`. The one
 * resolver for write checks and the taken marker's roster size (#1666).
 */
export async function rosterOn(
  ddb: Pick<DynamoDBClientService, 'queryGSI'>,
  client: DynamoDBDocumentClient,
  tenantId: string,
  schoolId: string,
  sectionId: string,
  date: string,
): Promise<Set<string>> {
  return rosterIdsOn(await rosterRows(ddb, client, tenantId, schoolId, sectionId), date);
}

export function rosterIdsOn(rows: readonly SectionEnrollment[], date: string): Set<string> {
  return new Set(rows.filter((e) => associationCoversDate(e as never, date)).map((e) => e.studentId));
}

/** Every association the classroom has had, from every page. */
export async function rosterRows(
  ddb: Pick<DynamoDBClientService, 'queryGSI'>,
  client: DynamoDBDocumentClient,
  tenantId: string,
  schoolId: string,
  sectionId: string,
): Promise<SectionEnrollment[]> {
  const rows = await queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
    const page = await ddb.queryGSI<SectionEnrollment>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), `SEC_ENROLL#${sectionId}#`, 'begins_with',
      undefined, undefined, undefined, limit, true, startKey,
    );
    return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
  });
  return rows;
}
