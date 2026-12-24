/**
 * One student's result cards at one school, read through their enrollments.
 * A school-wide read filtered by student examines one page of the whole school
 * and misses every student past it.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import type { ResultCard } from '../common/entities/result-card.entity';

/** Every card on one index partition of the caller's tenant. */
export function cardsAt(
  ddb: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  index: 'GSI2' | 'GSI3',
  partition: string,
  context: RequestContext,
): Promise<ResultCard[]> {
  return queryEveryPage<ResultCard>(async (startKey, limit) => {
    const page = await ddb.queryGSI<ResultCard>(
      client, index, partition, 'result-card#', 'begins_with',
      'tenantId = :tenantId', { ':tenantId': context.tenantId }, undefined, limit, true, startKey,
    );
    return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
  });
}

export async function cardsOfStudent(
  ddb: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  studentId: string,
  filter: { schoolId: string; enrollmentId?: string },
  context: RequestContext,
): Promise<ResultCard[]> {
  const enrollments = await queryEveryPage<{ enrollmentId: string }>(async (startKey, limit) => {
    const page = await ddb.queryGSI<{ enrollmentId: string }>(
      client, 'GSI2', studentId, 'ENROLLMENT#', 'begins_with',
      'tenantId = :tenantId AND schoolId = :schoolId',
      { ':tenantId': context.tenantId, ':schoolId': filter.schoolId },
      undefined, limit, true, startKey,
    );
    return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
  });
  const ids = [...new Set(enrollments.map((e) => e.enrollmentId))].filter((id) => !filter.enrollmentId || id === filter.enrollmentId);
  const cards = await Promise.all(ids.map((id) => cardsAt(ddb, client, 'GSI2', `enrollment#${id}`, context)));
  return cards.flat();
}
