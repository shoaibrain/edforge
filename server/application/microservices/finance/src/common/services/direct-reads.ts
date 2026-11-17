/**
 * Finance reads the identity and academics rows billing needs through its own
 * tenant-tagged session instead of their `/internal/*` routes (Platform Core
 * 3.B07/3.B08, decision `docs/decisions/core-internal-transport.md`).
 *
 * The client comes from the TokenVendingMachine, tagged with the tenant in the
 * caller's verified JWT. The finance ABAC role reads the other tables only under
 * `dynamodb:LeadingKeys = ${aws:PrincipalTag/tenant}`
 * (`TenantTemplateStack.applyFinanceDirectReadGrant`), so a tenant id that
 * disagrees with the token is refused by IAM, not by this code.
 *
 * Runtime flag `internalReadsDirect` (finance): `off` answers from the HTTP
 * route; `warn` still answers from HTTP, reads directly too and records
 * `InternalReadMismatch` / `InternalReadDirectFailure`; `enforce` answers from
 * the direct read and skips the route.
 */

import { Logger } from '@nestjs/common';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, QueryCommandOutput } from '@aws-sdk/lib-dynamodb';
import { recordCoreMetric } from '@app/common-utils';
import type { RequestContext } from '../entities/base.entity';
import type { AcademicYearRow } from './identity-client.service';

export const DIRECT_READS_FLAG = 'internalReadsDirect';
const MAX_PAGES = 20;
const academicsTable = () => process.env.ACADEMICS_TABLE_NAME || 'edforge-academics-basic';

export interface StudentEnrollmentRecord {
  enrollmentType?: string | null;
  entryDate?: string;
  entrySource?: string;
}

type ClientFor = (tenantId: string, jwtToken: string) => Promise<DynamoDBDocumentClient>;

export class DirectReads {
  constructor(private readonly clientFor: ClientFor) {}

  /** Every academic year of the school, read to the end. Throws on any failure. */
  async academicYears(schoolId: string, context: RequestContext): Promise<AcademicYearRow[]> {
    const items = await this.queryAll(
      context,
      process.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
      `SCHOOL#${schoolId}#YEAR#`,
      { filter: 'entityType = :entityType', values: { ':entityType': 'ACADEMIC_YEAR' } },
    );
    return items.flatMap((y) =>
      typeof y.yearId === 'string' && typeof y.name === 'string'
        ? [{
            yearId: y.yearId,
            name: y.name,
            startDate: typeof y.startDate === 'string' ? y.startDate : undefined,
            endDate: typeof y.endDate === 'string' ? y.endDate : undefined,
          }]
        : [],
    );
  }

  /** `studentId → enrollment type` for every enrollment of the school year. Throws on any failure. */
  async enrollmentTypesForYear(schoolId: string, academicYearId: string, context: RequestContext): Promise<Map<string, string>> {
    const items = await this.queryAll(context, academicsTable(), `ENROLLMENT#${schoolId}#${academicYearId}#`);
    const types = new Map<string, string>();
    for (const e of items) {
      if (typeof e.studentId === 'string' && typeof e.enrollmentType === 'string' && e.studentId && e.enrollmentType) {
        types.set(e.studentId, e.enrollmentType);
      }
    }
    return types;
  }

  /**
   * One student's enrollment for the school year, in the shape academics'
   * internal route answers: `enrollmentType` null when not enrolled; the entry
   * date falls back to the enrollment date as academics does.
   */
  async studentEnrollment(
    schoolId: string,
    academicYearId: string,
    studentId: string,
    context: RequestContext,
  ): Promise<StudentEnrollmentRecord> {
    const client = await this.clientFor(context.tenantId, context.jwtToken);
    const result = await client.send(new GetCommand({
      TableName: academicsTable(),
      Key: { tenantId: context.tenantId, entityKey: `ENROLLMENT#${schoolId}#${academicYearId}#${studentId}` },
    }));
    const e = result.Item as Record<string, unknown> | undefined;
    if (!e) return { enrollmentType: null };
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const entryDate = str(e.entryDate) ?? str(e.enrollmentDate);
    const entrySource = str(e.entrySource);
    return {
      enrollmentType: str(e.enrollmentType) ?? null,
      ...(entryDate && { entryDate }),
      ...(entrySource && { entrySource }),
    };
  }

  private async queryAll(
    context: RequestContext,
    tableName: string,
    skPrefix: string,
    opts: { filter?: string; values?: Record<string, unknown> } = {},
  ): Promise<Record<string, unknown>[]> {
    const client = await this.clientFor(context.tenantId, context.jwtToken);
    const items: Record<string, unknown>[] = [];
    let startKey: QueryCommandOutput['LastEvaluatedKey'];
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await client.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'tenantId = :tenantId AND begins_with(entityKey, :skPrefix)',
        FilterExpression: opts.filter,
        ExpressionAttributeValues: { ':tenantId': context.tenantId, ':skPrefix': skPrefix, ...opts.values },
        ExclusiveStartKey: startKey,
      }));
      items.push(...((result.Items ?? []) as Record<string, unknown>[]));
      startKey = result.LastEvaluatedKey;
      if (!startKey) return items;
    }
    throw new Error(`${tableName} ${skPrefix.split('#')[0]} read still unfinished after ${MAX_PAGES} pages`);
  }
}

/**
 * The `warn` step: the HTTP answer is served; the direct read runs beside it
 * and only records whether it agreed. It never fails the request.
 */
export async function shadowCompare<T>(
  read: string,
  served: T,
  direct: () => Promise<T>,
  same: (a: T, b: T) => boolean,
  logger: Logger,
): Promise<void> {
  try {
    if (!same(served, await direct())) recordCoreMetric('InternalReadMismatch', { Service: 'finance', Read: read });
  } catch (error: unknown) {
    logger.warn(`${read}: direct read failed in warn mode: ${error instanceof Error ? error.message : String(error)}`);
    recordCoreMetric('InternalReadDirectFailure', { Service: 'finance', Read: read });
  }
}

export function sameAcademicYears(a: AcademicYearRow[], b: AcademicYearRow[]): boolean {
  const key = (rows: AcademicYearRow[]) =>
    rows.map((y) => `${y.yearId}|${y.name}|${y.startDate ?? ''}|${y.endDate ?? ''}`).sort().join('\n');
  return key(a) === key(b);
}

export function sameEnrollmentTypes(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([studentId, type]) => b.get(studentId) === type);
}

export function sameStudentEnrollment(a: StudentEnrollmentRecord, b: StudentEnrollmentRecord): boolean {
  const key = (r: StudentEnrollmentRecord) => `${r.enrollmentType ?? ''}|${r.entryDate ?? ''}|${r.entrySource ?? ''}`;
  return key(a) === key(b);
}
