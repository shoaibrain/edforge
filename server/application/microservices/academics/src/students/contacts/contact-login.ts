import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import type { Guardian, Student } from '../../common/entities/student.entity';
import { studentContactGsi2pk, type ContactEntity, type StudentContactEntity } from '../../common/entities/contact.entity';
import type { DynamoDBClientService } from '../../common/services/dynamodb-client.service';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/**
 * #1625 — a Contact's `loginUserId` follows the portal link of its guardian
 * rows: set when a row is linked, removed once no child's row of the
 * contact names that user any more.
 */
export function contactLoginSet(table: string, tenantId: string, contactId: string, userId: string, now: string): TransactItem {
  return {
    Update: {
      TableName: table,
      Key: { tenantId, entityKey: EntityKeyBuilder.contact(contactId) },
      UpdateExpression: 'SET loginUserId = :uid, updatedAt = :now',
      ConditionExpression: 'attribute_exists(entityKey)',
      ExpressionAttributeValues: { ':uid': userId, ':now': now },
    },
  };
}

/** Removes the login only while it is still this user, so a contact relinked meanwhile is left alone. */
export function contactLoginClear(table: string, tenantId: string, contactId: string, userId: string, now: string): TransactItem {
  return {
    Update: {
      TableName: table,
      Key: { tenantId, entityKey: EntityKeyBuilder.contact(contactId) },
      UpdateExpression: 'SET updatedAt = :now REMOVE loginUserId',
      ConditionExpression: 'loginUserId = :uid',
      ExpressionAttributeValues: { ':uid': userId, ':now': now },
    },
  };
}

type Reader = Pick<DynamoDBClientService, 'getItem' | 'queryGSI' | 'batchGetItems'>;

/**
 * The clears an unlink needs: for each guardian losing `userId` on
 * `studentId`, its contact's login when the contact still holds that user
 * and no other live child's row of the contact is linked to it.
 */
export async function contactLoginClears(
  ddb: Reader, client: DynamoDBDocumentClient, table: string, tenantId: string, studentId: string, ended: Guardian[], now: string,
): Promise<TransactItem[]> {
  const items: TransactItem[] = [];
  const done = new Set<string>();
  for (const g of ended) {
    if (!g.contactId || !g.userId || done.has(g.contactId)) continue;
    done.add(g.contactId);
    const contact = await ddb.getItem<ContactEntity>(client, tenantId, EntityKeyBuilder.contact(g.contactId));
    if (!contact || contact.loginUserId !== g.userId) continue;
    const page = await ddb.queryGSI<StudentContactEntity>(
      client, 'GSI2', studentContactGsi2pk(g.contactId), 'STUDENT#', 'begins_with', 'tenantId = :tenantId', { ':tenantId': tenantId },
    );
    const others = page.items.filter((a) => a.entityType === 'STUDENT_CONTACT' && a.isActive !== false && a.studentId !== studentId);
    const students = others.length
      ? await ddb.batchGetItems<Student>(client, others.map((a) => ({ tenantId, entityKey: EntityKeyBuilder.student(a.studentId) })))
      : [];
    const stillLinked = students.some((s) => !s.mergedIntoStudentId && (s.guardians ?? []).some((o) => o.contactId === g.contactId && o.userId === g.userId));
    if (!stillLinked) items.push(contactLoginClear(table, tenantId, g.contactId, g.userId, now));
  }
  return items;
}
