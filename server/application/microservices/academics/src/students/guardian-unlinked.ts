import { Logger } from '@nestjs/common';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  ACADEMICS_EVENT_SOURCE,
  GUARDIAN_UNLINKED_DETAIL_TYPE,
  newOutboxItem,
  signDetail,
  type GuardianUnlinkedDetail,
  type OutboxItem,
} from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';

/**
 * CORE-5.B14 (LC-14) — a guardian link row was deleted (the guardian removed,
 * or relinked to another user). The outbox item rides the delete's
 * transaction; the worker counts the user's link rows still at the school and
 * publishes a signed `GuardianUnlinked` event, which identity consumes to
 * drop the guardian grant once no linked child remains (5.B15).
 */
export const GUARDIAN_UNLINKED = 'GUARDIAN_UNLINKED';

export interface GuardianUnlinkedPayload extends Record<string, unknown> {
  userId: string;
  schoolId: string;
  studentId: string;
}

export function guardianUnlinkedItem(tenantId: string, payload: GuardianUnlinkedPayload, now: Date = new Date()): OutboxItem<GuardianUnlinkedPayload> {
  return newOutboxItem<GuardianUnlinkedPayload>(tenantId, GUARDIAN_UNLINKED, payload, now);
}

function isPayload(p: unknown): p is GuardianUnlinkedPayload {
  const v = p as Partial<GuardianUnlinkedPayload> | null;
  return !!v && typeof v.userId === 'string' && !!v.userId && typeof v.schoolId === 'string' && !!v.schoolId && typeof v.studentId === 'string';
}

export class GuardianUnlinkedPublisher {
  private readonly logger = new Logger(GuardianUnlinkedPublisher.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private eventBridge?: EventBridgeClient,
  ) {}

  /** Publishes the event; any failure throws, so the outbox retries it. */
  async handle(item: OutboxItem): Promise<GuardianUnlinkedDetail | undefined> {
    if (!isPayload(item.payload)) {
      this.logger.error({ action: 'guardian_unlinked.malformed', outboxKey: item.entityKey });
      return undefined;
    }
    const busName = this.env.EVENT_BUS_NAME;
    if (!busName) throw new Error('EVENT_BUS_NAME is not set');
    const p = item.payload;
    const detail = signDetail(
      {
        eventType: GUARDIAN_UNLINKED_DETAIL_TYPE,
        timestamp: new Date().toISOString(),
        tenantId: item.tenantId,
        schoolId: p.schoolId,
        userId: p.userId,
        studentId: p.studentId,
        remainingLinkedStudentsAtSchool: await this.remaining(item.tenantId, p.userId, p.schoolId),
      },
      this.env.JOB_CONTEXT_KEY,
    ) as GuardianUnlinkedDetail;
    this.eventBridge ??= new EventBridgeClient({});
    const out = await this.eventBridge.send(new PutEventsCommand({
      Entries: [{ Source: ACADEMICS_EVENT_SOURCE, DetailType: GUARDIAN_UNLINKED_DETAIL_TYPE, Detail: JSON.stringify(detail), EventBusName: busName }],
    }));
    if (out.FailedEntryCount) throw new Error(`GuardianUnlinked not accepted: ${out.Entries?.[0]?.ErrorCode ?? 'unknown'}`);
    this.logger.log({ action: 'guardian_unlinked.published', schoolId: p.schoolId, remaining: detail.remainingLinkedStudentsAtSchool });
    return detail;
  }

  private async remaining(tenantId: string, userId: string, schoolId: string): Promise<number> {
    let count = 0;
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.ddb.getSystemClient().send(new QueryCommand({
        TableName: this.ddb.getTableName(),
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        FilterExpression: 'schoolId = :s',
        ExpressionAttributeValues: { ':t': tenantId, ':p': EntityKeyBuilder.guardianLinkPrefix(userId), ':s': schoolId },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }));
      count += page.Items?.length ?? 0;
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return count;
  }
}
