import { localIsoDate } from '@app/common-utils';
import { addDaysUTC } from '../common/school-calendar';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { GSIKeyBuilder } from '../common/entities/base.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';

/**
 * CORE-12.B01 (UX-20) — one definition of a school's enrollment counts for an
 * academic year, used by the dashboard overview and the enrollment summary.
 * `active` is the DTO alias of `enrolled` (see `EnrollmentStatus`), so both
 * count as enrolled.
 */
export interface EnrollmentCounts {
  totalEnrolled: number;
  byGradeLevel: Record<string, number>;
  byStatus: Record<string, number>;
  recentEnrollments: number;
  recentWithdrawals: number;
}

export const isEnrolled = (status: string): boolean => status === 'enrolled' || status === 'active';

/**
 * `recentSince` (YYYY-MM-DD) widens or narrows the recent window, e.g. to the
 * term start; default the 30 days before the school's today in `timeZone` (#1793).
 */
export function summariseEnrollments(items: Enrollment[], now: Date = new Date(), recentSince?: string, timeZone?: string | null): EnrollmentCounts {
  const byGradeLevel: Record<string, number> = {};
  const byStatus: Record<string, number> = { enrolled: 0, pending: 0, withdrawn: 0, graduated: 0, transferred: 0 };
  const since = recentSince ?? addDaysUTC(localIsoDate(timeZone, now), -30);
  let recentEnrollments = 0;
  let recentWithdrawals = 0;
  for (const e of items) {
    // ACAD-5.B07 — a test record is not a real enrollment.
    if (e.isTestRecord) continue;
    const status = isEnrolled(e.status) ? 'enrolled' : e.status;
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    if (status === 'enrolled') {
      byGradeLevel[e.gradeLevel] = (byGradeLevel[e.gradeLevel] ?? 0) + 1;
      if (e.enrollmentDate >= since) recentEnrollments++;
    }
    if (status === 'withdrawn' && e.withdrawalDate && e.withdrawalDate >= since) recentWithdrawals++;
  }
  return { totalEnrolled: byStatus.enrolled, byGradeLevel, byStatus, recentEnrollments, recentWithdrawals };
}

/** Every enrollment record of the school for the year, across all pages. */
export async function readYearEnrollments(
  ddb: DynamoDBClientService,
  client: Parameters<DynamoDBClientService['queryGSI']>[0],
  tenantId: string,
  schoolId: string,
  academicYearId: string,
): Promise<Enrollment[]> {
  const items: Enrollment[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.queryGSI<Enrollment>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), `ENROLLMENT#${academicYearId}#`, 'begins_with',
      'entityType = :entityType', { ':entityType': 'ENROLLMENT' }, undefined, 1000, true, startKey,
    );
    items.push(...page.items);
    startKey = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
  } while (startKey);
  return items;
}
