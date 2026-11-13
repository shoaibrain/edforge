import type { LedgerAuditEntry } from '@aibrains/shared-types';
import type { LedgerAuditEntity } from '../entities/finance-ledger-audit.entity';

export function ledgerAuditEntityToDto(e: LedgerAuditEntity): LedgerAuditEntry {
  return {
    id: e.auditId,
    action: e.action,
    subjectType: e.subjectType,
    subjectId: e.subjectId,
    schoolId: e.schoolId,
    ...(e.studentId ? { studentId: e.studentId } : {}),
    actorId: e.actorId,
    ...(e.actorRole ? { actorRole: e.actorRole } : {}),
    ...(e.actorSchoolRole ? { actorSchoolRole: e.actorSchoolRole } : {}),
    ...(e.correlationId ? { correlationId: e.correlationId } : {}),
    ...(e.reason ? { reason: e.reason } : {}),
    ...(e.amount !== undefined ? { amount: e.amount } : {}),
    ...(e.refs ? { refs: e.refs } : {}),
    ...(e.before ? { before: e.before } : {}),
    ...(e.after ? { after: e.after } : {}),
    occurredAt: e.occurredAt,
  };
}
