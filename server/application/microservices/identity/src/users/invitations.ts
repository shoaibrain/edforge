import { v4 as uuid } from 'uuid';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { InvitationKind, UserInvitationDto } from '@aibrains/shared-types';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { INVITE_VALID_DAYS } from './account-status';

/**
 * CORE-8.B03 (LC-09) — one row per invitation sent, under the user:
 * `USER#{userId}#INVITE#{sentAt}#{invitationId}`. The USER row's
 * `lastInvitedAt` follows the latest one, so the account status (8.B01)
 * knows when the invitation lapses.
 */
export interface UserInvitationRow extends UserInvitationDto {
  tenantId: string;
  entityKey: string;
  entityType: 'USER_INVITATION';
  createdAt: string;
}

export const invitationPrefix = (userId: string): string => `USER#${userId}#INVITE#`;

export function invitationRow(tenantId: string, userId: string, kind: InvitationKind, sentBy: string, sentAt: string = new Date().toISOString()): UserInvitationRow {
  const invitationId = uuid();
  return {
    tenantId,
    entityKey: `${invitationPrefix(userId)}${sentAt}#${invitationId}`,
    entityType: 'USER_INVITATION',
    invitationId,
    userId,
    kind,
    sentAt,
    sentBy,
    expiresAt: new Date(Date.parse(sentAt) + INVITE_VALID_DAYS * 86_400_000).toISOString(),
    createdAt: sentAt,
  };
}

export function invitationDto(row: UserInvitationRow): UserInvitationDto {
  const { invitationId, userId, kind, sentAt, sentBy, expiresAt } = row;
  return { invitationId, userId, kind, sentAt, sentBy, expiresAt };
}

export class InvitationHistory {
  constructor(private readonly ddb: DynamoDBClientService) {}

  /** The invitation row and the user's `lastInvitedAt`, in one write (for an invitation sent to an existing user). */
  async record(client: DynamoDBDocumentClient, context: RequestContext, userId: string, kind: InvitationKind, sentAt?: string): Promise<UserInvitationDto> {
    const row = invitationRow(context.tenantId, userId, kind, context.userId, sentAt);
    const table = this.ddb.getTableName();
    await this.ddb.transactWrite(client, [
      { Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      {
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.user(userId) },
          UpdateExpression: 'SET lastInvitedAt = :sentAt, updatedAt = :sentAt, updatedBy = :by',
          ConditionExpression: 'attribute_exists(entityType)',
          ExpressionAttributeValues: { ':sentAt': row.sentAt, ':by': context.userId },
        },
      },
    ]);
    return invitationDto(row);
  }

  /** Every invitation sent to the user, newest first. */
  async list(client: DynamoDBDocumentClient, tenantId: string, userId: string): Promise<UserInvitationDto[]> {
    const rows: UserInvitationRow[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.ddb.query<UserInvitationRow>(
        client, tenantId, invitationPrefix(userId), 'entityType = :entityType', { ':entityType': 'USER_INVITATION' }, undefined, 100, cursor,
      );
      rows.push(...page.items);
      cursor = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (cursor);
    return rows.sort((a, b) => b.sentAt.localeCompare(a.sentAt)).map(invitationDto);
  }
}
