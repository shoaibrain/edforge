import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { flag, newOutboxItem, type OutboxItem } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { ClassworkItemStatus } from '../common/entities/classwork.entity';

export const PUBLISH_SCHEDULED_CLASSWORK = 'PUBLISH_SCHEDULED_CLASSWORK';

export interface ScheduledPublishPayload extends Record<string, unknown> {
  schoolId: string;
  sectionId: string;
  itemId: string;
  scheduledAt: string;
}

/** What a create or update does to the item's schedule; `undefined` leaves it alone. */
export interface ScheduleChange {
  status: ClassworkItemStatus;
  scheduledAt: string | null;
}

/**
 * ACAD-8.B08 (#1252.5) — a write's `scheduledAt`: a future time sets status
 * `scheduled`; `null` takes the item off the schedule (back to draft unless
 * the write names a status). Staged behind `acadClassworkSchedule`; while it
 * is off a `scheduledAt` is refused and status `scheduled` behaves as today.
 */
export async function scheduleChange(
  scheduledAt: string | null | undefined,
  status: ClassworkItemStatus | undefined,
  hadSchedule: boolean,
  now: Date = new Date(),
): Promise<ScheduleChange | undefined> {
  const on = ['on', 'enforce'].includes((await flag('academics', 'acadClassworkSchedule')) ?? 'off');
  if (scheduledAt === undefined) {
    if (on && status === 'scheduled' && !hadSchedule) {
      throw new BadRequestException({ code: 'CLASSWORK_SCHEDULE_REQUIRED', message: 'A scheduled item needs scheduledAt', meta: { field: 'scheduledAt' } });
    }
    return undefined;
  }
  if (!on) {
    throw new ConflictException({ code: 'CLASSWORK_SCHEDULE_DISABLED', message: 'Scheduled publishing is not turned on for this tenant', meta: { flag: 'acadClassworkSchedule' } });
  }
  if (scheduledAt === null) return { status: status && status !== 'scheduled' ? status : 'draft', scheduledAt: null };
  if (status && status !== 'scheduled') {
    throw new BadRequestException({ code: 'CLASSWORK_SCHEDULE_STATUS', message: 'An item with scheduledAt is scheduled; leave status out or send scheduled', meta: { status } });
  }
  if (Date.parse(scheduledAt) <= now.getTime()) {
    throw new BadRequestException({ code: 'CLASSWORK_SCHEDULE_PAST', message: 'scheduledAt must be in the future', meta: { scheduledAt } });
  }
  return { status: 'scheduled', scheduledAt: new Date(scheduledAt).toISOString() };
}

/** The outbox item that publishes the item when it is due (the sweep runs every five minutes). */
export function scheduledPublishItem(tenantId: string, payload: ScheduledPublishPayload, now: Date = new Date()): OutboxItem<ScheduledPublishPayload> {
  const item = newOutboxItem<ScheduledPublishPayload>(tenantId, PUBLISH_SCHEDULED_CLASSWORK, payload, now);
  return { ...item, nextAttemptAt: payload.scheduledAt, gsi15sk: payload.scheduledAt };
}

/**
 * Publishes a due item, once: only while it is still `scheduled` for the
 * time this outbox item carries. A rescheduled, unscheduled, published or
 * deleted item is left alone (its newer schedule has its own outbox item).
 * An early delivery throws, so the outbox retries it later.
 */
export class ScheduledClassworkPublisher {
  private readonly logger = new Logger(ScheduledClassworkPublisher.name);

  constructor(private readonly ddb: DynamoDBClientService, private readonly now: () => Date = () => new Date()) {}

  async handle(item: OutboxItem): Promise<'published' | 'skipped'> {
    const p = item.payload as Partial<ScheduledPublishPayload>;
    if (!p.schoolId || !p.sectionId || !p.itemId || !p.scheduledAt) {
      this.logger.error({ action: 'classwork.scheduled_publish.malformed', outboxKey: item.entityKey });
      return 'skipped';
    }
    const at = this.now();
    if (Date.parse(p.scheduledAt) > at.getTime()) throw new Error(`scheduled for ${p.scheduledAt}, not due`);
    try {
      await this.ddb.getSystemClient().send(new UpdateCommand({
        TableName: this.ddb.getTableName(),
        Key: { tenantId: item.tenantId, entityKey: EntityKeyBuilder.classwork(p.schoolId, p.sectionId, p.itemId) },
        UpdateExpression: 'SET #status = :published, publishedAt = :now, updatedAt = :now, updatedBy = :by, #version = #version + :one',
        ConditionExpression: '#status = :scheduled AND scheduledAt = :at',
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
        ExpressionAttributeValues: { ':published': 'published', ':scheduled': 'scheduled', ':at': p.scheduledAt, ':now': at.toISOString(), ':by': 'system:scheduled-publish', ':one': 1 },
      }));
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') {
        this.logger.log({ action: 'classwork.scheduled_publish.skipped', itemId: p.itemId });
        return 'skipped';
      }
      throw error;
    }
    this.logger.log({ action: 'classwork.scheduled_publish.published', itemId: p.itemId, scheduledAt: p.scheduledAt });
    return 'published';
  }
}
