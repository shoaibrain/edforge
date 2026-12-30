import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { asReleased } from '../results/publish-run';
import { subjectPassed } from '@aibrains/shared-types';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { ResultCard } from '../common/entities/result-card.entity';

/** Whether the card says the student failed a subject, read as the card shows it. */
export function cardFailed(card: Pick<ResultCard, 'courseScores' | 'result'>): boolean {
  const scheme = card.result ? 'division' : 'letter';
  return !!card.courseScores?.some((s) => !subjectPassed(s, scheme));
}

/** An enrollment's live final-exam cards, read consistently within the tenant. */
export async function finalCards(
  dynamoDBClient: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  tenantId: string,
  enrollmentId: string,
): Promise<ResultCard[]> {
  const page = await dynamoDBClient.query<ResultCard>(
    client, tenantId, `RESULT_CARD#${enrollmentId}#`, 'isTerminalExam = :terminal', { ':terminal': true },
    undefined, 100, undefined, true,
  );
  // A card of an unreleased publish run is not a result that is out.
  return asReleased(dynamoDBClient, client, tenantId, page.items.filter((card) => card.isActive !== false));
}
