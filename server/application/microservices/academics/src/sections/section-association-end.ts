import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { sectionEnrollmentKey } from '../common/entities/section-enrollment.entity';
import { SECTION_OPEN } from '../common/section-state';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';

export type TransactItem = NonNullable<Parameters<DynamoDBClientService['transactWrite']>[1]>[number];

export interface SectionAssociationEnd { endDate: string; reason: string; now: string; lock?: boolean }

/**
 * The two writes that end a StudentSectionAssociation (ACAD-3.B04, ADR-11):
 * the association, with its reason and last day, and the section's counter.
 * A drop, a move and a school exit's cascade all end one this way.
 */
export function endSectionAssociationItems(
  tableName: string,
  context: Pick<RequestContext, 'tenantId' | 'userId'>,
  schoolId: string,
  sectionId: string,
  studentId: string,
  end: SectionAssociationEnd,
): TransactItem[] {
  return [
    {
      Update: {
        TableName: tableName,
        Key: { tenantId: context.tenantId, entityKey: sectionEnrollmentKey(schoolId, sectionId, studentId) },
        UpdateExpression: 'SET isActive = :isActive, droppedAt = :droppedAt, droppedBy = :droppedBy, dropReason = :dropReason, endDate = :endDate, updatedAt = :updatedAt, updatedBy = :updatedBy',
        ConditionExpression: 'isActive = :true',
        ExpressionAttributeValues: {
          ':isActive': false,
          ':droppedAt': end.now,
          ':droppedBy': context.userId,
          ':dropReason': end.reason,
          ':endDate': end.endDate,
          ':updatedAt': end.now,
          ':updatedBy': context.userId,
          ':true': true,
        },
      },
    },
    {
      Update: {
        TableName: tableName,
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.section(schoolId, sectionId) },
        UpdateExpression: 'SET currentEnrollment = currentEnrollment - :dec, updatedAt = :updatedAt',
        ConditionExpression: `currentEnrollment > :zero${end.lock ? ` AND ${SECTION_OPEN.condition}` : ''}`,
        ...(end.lock && { ExpressionAttributeNames: { ...SECTION_OPEN.names } }),
        ExpressionAttributeValues: { ':dec': 1, ':updatedAt': end.now, ':zero': 0, ...(end.lock && SECTION_OPEN.values) },
      },
    },
  ];
}
