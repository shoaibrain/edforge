import { Logger } from '@nestjs/common';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import {
  IDENTITY_EVENT_SOURCE,
  newOutboxItem,
  normaliseEmail,
  recordCoreMetric,
  signDetail,
  USER_EMAIL_CHANGED_DETAIL_TYPE,
  type OutboxItem,
  type UserEmailChangedDetail,
} from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { StaffKeyBuilder } from '../common/entities/staff.entity';
import type { User } from '../common/entities/user.entity';
import { peopleAuditRow, userAuditSnapshot, userAuditTarget } from '../common/services/people-audit.service';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** The identity outbox kind that puts `UserEmailChanged` on the bus. */
export const USER_EMAIL_CHANGED = 'USER_EMAIL_CHANGED';
export const EMAIL_SYNC_ACTOR = 'system:email-sync';

export interface UserEmailChangedPayload extends Record<string, unknown> {
  userId: string;
  email: string;
}

/**
 * CORE-13.B08 (DATA-13) — a user can change their email in Cognito; the copies
 * on the USER row and the linked STAFF row never followed, and neither did the
 * guardian copies in academics. When the verified Cognito email differs from
 * the USER row's, one transaction writes the new (normalised) email to USER
 * and the linked STAFF, records the change, and queues `UserEmailChanged` for
 * academics. The USER write is conditioned on the email read, so two
 * concurrent syncs write once.
 */
export async function syncAccountEmail(
  ddb: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  context: RequestContext,
  user: Pick<User, 'userId' | 'email' | 'staffId' | 'firstName' | 'lastName' | 'globalRole' | 'status'>,
  cognitoEmail: string | undefined,
  now: Date = new Date(),
): Promise<'unchanged' | 'synced'> {
  const email = normaliseEmail(cognitoEmail);
  if (!email || email === normaliseEmail(user.email)) return 'unchanged';
  const table = ddb.getTableName();
  const at = now.toISOString();
  const auditContext: RequestContext = { ...context, userId: EMAIL_SYNC_ACTOR };
  const items: TransactItem[] = [
    {
      Update: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.user(user.userId) },
        UpdateExpression: 'SET email = :email, gsi1pk = :gsi1pk, updatedAt = :at, updatedBy = :by',
        ConditionExpression: 'attribute_exists(entityKey) AND email = :old',
        ExpressionAttributeValues: { ':email': email, ':gsi1pk': GSIKeyBuilder.emailLookup(email), ':at': at, ':by': EMAIL_SYNC_ACTOR, ':old': user.email },
      },
    },
    ...(user.staffId ? [{
      Update: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: StaffKeyBuilder.staff(user.staffId) },
        UpdateExpression: 'SET email = :email, gsi2pk = :gsi2pk, updatedAt = :at, updatedBy = :by',
        ConditionExpression: 'attribute_exists(entityKey) AND userId = :userId',
        ExpressionAttributeValues: { ':email': email, ':gsi2pk': StaffKeyBuilder.emailLookup(email), ':at': at, ':by': EMAIL_SYNC_ACTOR, ':userId': user.userId },
      },
    } satisfies TransactItem] : []),
    { Put: { TableName: table, Item: newOutboxItem<UserEmailChangedPayload>(context.tenantId, USER_EMAIL_CHANGED, { userId: user.userId, email }, now), ConditionExpression: 'attribute_not_exists(entityKey)' } },
    {
      Put: {
        TableName: table,
        Item: peopleAuditRow(auditContext, {
          action: 'USER_EMAIL_CHANGED',
          ...userAuditTarget(user.userId),
          before: userAuditSnapshot(user),
          after: { ...userAuditSnapshot({ ...user, email }), emailChanged: true },
          reason: 'the sign-in email changed in Cognito',
          actorKind: 'system',
          actorUserId: EMAIL_SYNC_ACTOR,
        }),
      },
    },
  ];
  await ddb.transactWrite(client, items);
  return 'synced';
}

/** Puts a signed `UserEmailChanged` on the bus; a rejected publish throws, so the outbox retries it. */
export class UserEmailChangedPublisher {
  private readonly logger = new Logger(UserEmailChangedPublisher.name);

  constructor(private readonly env: NodeJS.ProcessEnv = process.env, private eventBridge?: EventBridgeClient) {}

  async handle(item: OutboxItem): Promise<UserEmailChangedDetail | undefined> {
    const p = item.payload as Partial<UserEmailChangedPayload>;
    if (!p?.userId || !p.email) {
      this.logger.error({ action: 'user_email_changed.malformed', outboxKey: item.entityKey });
      return undefined;
    }
    const busName = this.env.EVENT_BUS_NAME;
    if (!busName) throw new Error('EVENT_BUS_NAME is not set');
    const detail = signDetail(
      { eventType: USER_EMAIL_CHANGED_DETAIL_TYPE, timestamp: new Date().toISOString(), tenantId: item.tenantId, userId: p.userId, email: p.email },
      this.env.JOB_CONTEXT_KEY,
    ) as UserEmailChangedDetail;
    this.eventBridge ??= new EventBridgeClient({});
    const out = await this.eventBridge.send(new PutEventsCommand({
      Entries: [{ Source: IDENTITY_EVENT_SOURCE, DetailType: USER_EMAIL_CHANGED_DETAIL_TYPE, Detail: JSON.stringify(detail), EventBusName: busName }],
    }));
    if (out.FailedEntryCount) {
      recordCoreMetric('UserEmailChangedPublishFailed', { Service: 'identity' });
      throw new Error(`UserEmailChanged not accepted: ${out.Entries?.[0]?.ErrorCode ?? 'unknown'}`);
    }
    return detail;
  }
}
