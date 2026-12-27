import { ConflictException, ForbiddenException } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';
import { HttpClientService } from '@app/http-client';
import type { TransferCertificateDto } from '@aibrains/shared-types';
import type { RequestContext } from '../common/entities/base.entity';

export interface TransferCertificateDuesNote {
  duesOverrideReason: string;
  /** Absent when finance could not be read. */
  duesBalance?: number;
}

const LEADERS = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);

/**
 * #1479 — the student's account balance from finance, read with the caller's
 * own token (`billing:view` at the school). Undefined when it cannot be read
 * (no permission, no account, finance down): the caller treats that as unknown.
 */
export class StudentDuesReader {
  private readonly financeUrl = process.env.FINANCE_SERVICE_URL || 'http://finance-api.default.sc:3010';

  constructor(private readonly http: HttpClientService) {}

  async balance(schoolId: string, studentId: string, context: RequestContext): Promise<number | undefined> {
    try {
      const r = await this.http.get<{ items?: Array<{ studentId?: string; balance?: number }> }>(
        `${this.financeUrl}/finance/schools/${encodeURIComponent(schoolId)}/student-accounts?studentId=${encodeURIComponent(studentId)}`, {}, context,
      );
      const row = r.data?.items?.find((a) => a.studentId === studentId);
      return typeof row?.balance === 'number' && Number.isFinite(row.balance) ? row.balance : undefined;
    } catch {
      return undefined;
    }
  }
}

/**
 * With `acadTransferCertificateDues` on, a transfer certificate for a student
 * who owes money, or whose balance cannot be read, is a warning (409) until a
 * school leader gives a reason; then it goes through and the reason and the
 * balance are audited. Never a flat refusal: the school decides. A student
 * with nothing owed is not asked.
 */
export async function transferCertificateDues(
  reader: StudentDuesReader,
  schoolId: string,
  studentId: string,
  tc: TransferCertificateDto | { duesOverrideReason?: string } | undefined,
  actingRole: string | undefined,
  context: RequestContext,
): Promise<TransferCertificateDuesNote | undefined> {
  if (!tc || !(await academicFlagOn('acadTransferCertificateDues', context.tenantId))) return undefined;
  const balance = await reader.balance(schoolId, studentId, context);
  if (balance !== undefined && balance <= 0) return undefined;
  if (!tc.duesOverrideReason) {
    throw new ConflictException({
      code: 'TRANSFER_CERTIFICATE_DUES_OUTSTANDING',
      message: balance === undefined
        ? 'The fee balance could not be checked. A principal can issue the certificate with a reason.'
        : 'This student has fees outstanding. A principal can issue the certificate with a reason.',
      meta: { checked: balance !== undefined, ...(balance !== undefined && { balance }) },
    });
  }
  if (!actingRole || !LEADERS.has(actingRole)) {
    throw new ForbiddenException({ code: 'TRANSFER_CERTIFICATE_OVERRIDE_NOT_ALLOWED', message: 'Only a principal or administrator can issue a certificate over outstanding fees' });
  }
  return { duesOverrideReason: tc.duesOverrideReason, ...(balance !== undefined && { duesBalance: balance }) };
}
