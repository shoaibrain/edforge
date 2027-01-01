import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import type { Guardian } from '../../common/entities/student.entity';
import type { StudentContactEntity } from '../../common/entities/contact.entity';
import type { DynamoDBClientService } from '../../common/services/dynamodb-client.service';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

const portalFacts = (g: Guardian) => ({ hasPortalAccess: !!g.hasPortalAccess, linkStatus: g.linkStatus, portalIntent: !!g.portalIntent });

/**
 * #1625 — the portal facts of guardian rows that changed on the student,
 * written to their StudentContactAssociation rows in the same transaction.
 * A guardian with no live association (not back-filled yet) is left alone, so
 * the student write never fails on it.
 */
export async function associationPortalItems(
  ddb: Pick<DynamoDBClientService, 'getItem'>,
  client: DynamoDBDocumentClient,
  table: string,
  tenantId: string,
  studentId: string,
  before: Guardian[] = [],
  after: Guardian[] = [],
  actor: string,
  now: string,
): Promise<TransactItem[]> {
  const stored = new Map(before.map((g) => [g.guardianId, g]));
  const items: TransactItem[] = [];
  const done = new Set<string>();
  for (const g of after) {
    const prev = stored.get(g.guardianId);
    if (!prev || !g.contactId || done.has(g.contactId)) continue;
    const facts = portalFacts(g);
    if (JSON.stringify(facts) === JSON.stringify(portalFacts(prev))) continue;
    done.add(g.contactId);
    const key = EntityKeyBuilder.studentContact(studentId, g.contactId);
    const association = await ddb.getItem<StudentContactEntity>(client, tenantId, key, true);
    if (!association || association.isActive === false) continue;
    const values: Record<string, unknown> = { ':access': facts.hasPortalAccess, ':now': now, ':by': actor };
    const set = ['hasPortalAccess = :access', 'updatedAt = :now', 'updatedBy = :by'];
    const remove: string[] = [];
    if (facts.linkStatus) {
      set.push('linkStatus = :status');
      values[':status'] = facts.linkStatus;
    } else remove.push('linkStatus');
    if (facts.portalIntent) {
      set.push('portalIntent = :intent');
      values[':intent'] = true;
    } else remove.push('portalIntent');
    items.push({
      Update: {
        TableName: table,
        Key: { tenantId, entityKey: key },
        UpdateExpression: `SET ${set.join(', ')}${remove.length ? ` REMOVE ${remove.join(', ')}` : ''}`,
        ConditionExpression: 'attribute_exists(entityKey)',
        ExpressionAttributeValues: values,
      },
    });
  }
  return items;
}
