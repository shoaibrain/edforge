import { EntityKeyBuilder } from './base.entity';

/**
 * CORE-5.B03 (GP-04, GP-07) — a guardian's portal account linked to a
 * student. Written in the same transaction as the guardian's `userId` on the
 * student row and deleted when that link goes, so the two never disagree.
 * Parent scope reads a user's children with one prefix query on
 * `GUARDIAN_LINK#{userId}#` (5.B05) instead of scanning students.
 */
export interface GuardianLink {
  tenantId: string;
  entityKey: string;
  entityType: 'GUARDIAN_LINK';
  userId: string;
  studentId: string;
  guardianId: string;
  schoolId: string;
  linkedAt: string;
  linkedBy: string;
}

export function createGuardianLink(
  tenantId: string,
  link: Pick<GuardianLink, 'userId' | 'studentId' | 'guardianId' | 'schoolId'>,
  linkedBy: string,
  now: string = new Date().toISOString(),
): GuardianLink {
  return {
    tenantId,
    entityKey: EntityKeyBuilder.guardianLink(link.userId, link.studentId),
    entityType: 'GUARDIAN_LINK',
    ...link,
    linkedAt: now,
    linkedBy,
  };
}
