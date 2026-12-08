import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { createGuardianLink } from '../common/entities/guardian-link.entity';
import type { Guardian, Student } from '../common/entities/student.entity';
import { contactLoginSet } from './contacts/contact-login';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

export interface GuardianLinkWrite {
  table: string;
  tenantId: string;
  student: Pick<Student, 'studentId' | 'primarySchoolId' | 'guardians' | 'version'>;
  guardianIndex: number;
  userId: string;
  linkedBy: string;
  now: string;
  /** Extra guardian fields to set with the link (5.B08 `linkStatus`). */
  guardianFields?: Partial<Guardian>;
  /** Write only if the student row still carries this version (the worker's read). */
  expectVersion?: number;
}

/**
 * CORE-5.B03 — the guardian's `userId` and its `GUARDIAN_LINK` row in one
 * transaction, the student update conditioned on the row existing (and, when
 * given, on its version), a link a previous user held dropped unless another
 * guardian of the student still names that user. Bumps the student version.
 */
export function guardianLinkTransaction(w: GuardianLinkWrite): { items: TransactItem[]; guardians: Guardian[]; staleUserId?: string } {
  const guardians = [...(w.student.guardians ?? [])];
  const previousUserId = guardians[w.guardianIndex].userId;
  const linked: Guardian = { ...guardians[w.guardianIndex], userId: w.userId, hasPortalAccess: true, ...w.guardianFields };
  if (w.guardianFields && 'linkFailureCode' in w.guardianFields && w.guardianFields.linkFailureCode === undefined) delete linked.linkFailureCode;
  guardians[w.guardianIndex] = linked;
  const staleUserId = previousUserId && previousUserId !== w.userId && !guardians.some((g) => g.userId === previousUserId) ? previousUserId : undefined;
  const key = { tenantId: w.tenantId, entityKey: EntityKeyBuilder.student(w.student.studentId) };
  const versioned = w.expectVersion !== undefined;
  const items: TransactItem[] = [
    {
      Update: {
        TableName: w.table,
        Key: key,
        UpdateExpression: 'SET guardians = :guardians, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: {
          ':guardians': guardians, ':updatedAt': w.now, ':updatedBy': w.linkedBy, ':zero': 0, ':inc': 1,
          ...(versioned && { ':v': w.expectVersion }),
        },
        ConditionExpression: versioned ? 'attribute_exists(entityKey) AND #version = :v' : 'attribute_exists(entityKey)',
      },
    },
    {
      Put: {
        TableName: w.table,
        Item: createGuardianLink(
          w.tenantId,
          { userId: w.userId, studentId: w.student.studentId, guardianId: linked.guardianId, schoolId: w.student.primarySchoolId },
          w.linkedBy,
          w.now,
        ),
      },
    },
  ];
  // #1625 — the person's login follows the link onto their Contact.
  if (linked.contactId) items.push(contactLoginSet(w.table, w.tenantId, linked.contactId, w.userId, w.now));
  if (staleUserId) {
    items.push({ Delete: { TableName: w.table, Key: { tenantId: w.tenantId, entityKey: EntityKeyBuilder.guardianLink(staleUserId, w.student.studentId) } } });
  }
  return { items, guardians, staleUserId };
}
