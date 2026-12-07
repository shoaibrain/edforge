import { newOutboxItem, zonedMidnightUtc, type OutboxItem } from '@app/common-utils';
import type { UpdateEmploymentStatusDto } from '@aibrains/shared-types';

/**
 * CORE-6.B06 (LC-06; POL-02 future-dated transitions honoured) — a staff
 * transition dated after today is stored as an outbox item due at the start
 * of its effective date in the tenant's timezone (UTC when unset, #1545);
 * the identity outbox sweep runs it then, against
 * the staff member's status at that time. One pending schedule per staff
 * member (a deterministic id): a second one is refused until it has run.
 */
export const STAFF_LIFECYCLE_SCHEDULED = 'STAFF_LIFECYCLE_SCHEDULED';

export interface StaffLifecycleScheduledPayload extends Record<string, unknown> {
  staffId: string;
  request: UpdateEmploymentStatusDto;
  actorUserId: string;
}

export function scheduledTransitionId(staffId: string): string {
  return `lifecycle-${staffId}`;
}

export function scheduledTransitionKey(staffId: string): string {
  return `OUTBOX#${scheduledTransitionId(staffId)}`;
}

export function scheduledTransitionItem(
  tenantId: string,
  staffId: string,
  request: UpdateEmploymentStatusDto,
  actorUserId: string,
  now: Date = new Date(),
  timeZone?: string,
): OutboxItem<StaffLifecycleScheduledPayload> {
  const due = zonedMidnightUtc(request.effectiveDate, timeZone);
  const item = newOutboxItem<StaffLifecycleScheduledPayload>(tenantId, STAFF_LIFECYCLE_SCHEDULED, { staffId, request, actorUserId }, now, scheduledTransitionId(staffId));
  return { ...item, nextAttemptAt: due, gsi15sk: due };
}

/** The Put for a schedule: replaces a finished one, never a pending one. */
export function scheduledTransitionPut(tableName: string, item: OutboxItem) {
  return {
    Put: {
      TableName: tableName,
      Item: item,
      ConditionExpression: 'attribute_not_exists(entityKey) OR #status <> :pending',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':pending': 'pending' },
    },
  };
}
