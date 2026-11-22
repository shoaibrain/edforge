import { versionGuard, type AcademicAuditEvent } from '@app/common-utils';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import type { TransferCertificateWrite } from './transfer-certificate';

/** ACAD-5.B11 — the audit event of a school exit, on the association that ends. */
export function exitAuditEvent(
  schoolId: string, academicYearId: string, studentId: string, action: string,
  before: Pick<Enrollment, 'status' | 'exitWithdrawDate' | 'exitWithdrawTypeDescriptor'>, after: Record<string, unknown>, reason?: string,
): AcademicAuditEvent {
  return {
    schoolId,
    action,
    target: { type: 'StudentSchoolAssociation', id: EntityKeyBuilder.enrollment(schoolId, academicYearId, studentId) },
    before: { status: before.status, exitWithdrawDate: before.exitWithdrawDate ?? null, exitWithdrawTypeDescriptor: before.exitWithdrawTypeDescriptor ?? null },
    after,
    ...(reason && { reason }),
  };
}

/** The descriptor the year-end close stores: the year was completed, the student did not leave. */
export const YEAR_END_EXIT_TYPE = 'End of school year';

/** The lifecycle half of an association's guard: the status it was read in, or none on a row written before statuses were stored. */
export function statusGuard(read: Pick<Enrollment, 'status'>): { condition: string; values: Record<string, unknown> } {
  return read.status
    ? { condition: '#status = :current', values: { ':current': read.status } }
    : { condition: 'attribute_not_exists(#status)', values: {} };
}

/** What one exit of a StudentSchoolAssociation stores; the paths differ only in these values. */
export interface AssociationExit {
  status: 'withdrawn' | 'transferred' | 'graduated';
  exitDate: string;
  exitType: string;
  withdrawalDate?: string;
  notes?: string;
  tc?: TransferCertificateWrite;
  /** A promotion's terminal decision, written once with the exit. */
  promotionDecision?: string;
  now: string;
  by: string;
}

/**
 * ACAD-QA-1 — the one exit transition of a StudentSchoolAssociation, the
 * update every exit path commits. An association is exited at most once, so
 * the row must still be in the status and at the version it was read with
 * (`attribute_not_exists` for a row written before it carried one), and the
 * write bumps the version: of two exits racing on one row, the second fails.
 */
export function exitAssociation(table: string, tenantId: string, entityKey: string, read: Pick<Enrollment, 'status' | 'version'>, exit: AssociationExit) {
  const guard = versionGuard(read);
  const lifecycle = statusGuard(read);
  const decided = exit.promotionDecision !== undefined;
  return {
    Update: {
      TableName: table,
      Key: { tenantId, entityKey },
      UpdateExpression: 'SET #status = :status, exitWithdrawDate = :exitWithdrawDate, exitWithdrawTypeDescriptor = :exitWithdrawTypeDescriptor, endDate = :endDate'
        + `${exit.withdrawalDate !== undefined ? ', withdrawalDate = :withdrawalDate' : ''}${exit.notes !== undefined ? ', notes = :notes' : ''}`
        + `${decided ? ', promotionDecision = :decision' : ''}`
        + `, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc${exit.tc?.set ?? ''}`,
      ConditionExpression: `${decided ? 'attribute_not_exists(promotionDecision) AND ' : ''}${lifecycle.condition} AND ${guard.condition}`,
      ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
      ExpressionAttributeValues: {
        ':status': exit.status,
        ...lifecycle.values,
        ':exitWithdrawDate': exit.exitDate,
        ':exitWithdrawTypeDescriptor': exit.exitType,
        ':endDate': exit.exitDate,
        ...(exit.withdrawalDate !== undefined && { ':withdrawalDate': exit.withdrawalDate }),
        ...(exit.notes !== undefined && { ':notes': exit.notes }),
        ...(decided && { ':decision': exit.promotionDecision }),
        ':updatedAt': exit.now,
        ':updatedBy': exit.by,
        ':zero': 0,
        ':inc': 1,
        ...guard.values,
        ...exit.tc?.values,
      },
    },
  };
}
