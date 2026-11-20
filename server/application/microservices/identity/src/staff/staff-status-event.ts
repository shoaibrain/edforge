import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { newOutboxItem, type OutboxItem } from '@app/common-utils';
import type { StaffLifecyclePlanDto } from '@aibrains/shared-types';

/**
 * CORE-6.B05 — `StaffStatusChanged`, published once per executed transition:
 * it rides the status write as an outbox item and is put on the bus by the
 * outbox (inline, else the sweep). A rejected publish throws so it is retried.
 */
export const STAFF_STATUS_CHANGED = 'STAFF_STATUS_CHANGED';
export const IDENTITY_EVENT_SOURCE = 'edforge.identity-service';

export interface StaffStatusChangedDetail extends Record<string, unknown> {
  eventType: 'StaffStatusChanged';
  timestamp: string;
  tenantId: string;
  staffId: string;
  previousStatus: string;
  newStatus: string;
  effectiveDate: string;
}

export function staffStatusChangedItem(tenantId: string, plan: StaffLifecyclePlanDto, now: Date = new Date()): OutboxItem<StaffStatusChangedDetail> {
  return newOutboxItem<StaffStatusChangedDetail>(tenantId, STAFF_STATUS_CHANGED, {
    eventType: 'StaffStatusChanged',
    timestamp: now.toISOString(),
    tenantId,
    staffId: plan.staffId,
    previousStatus: plan.from,
    newStatus: plan.to,
    effectiveDate: plan.effectiveDate,
  }, now);
}

export class StaffStatusEventPublisher {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env, private eventBridge?: EventBridgeClient) {}

  async publish(detail: StaffStatusChangedDetail): Promise<void> {
    const busName = this.env.EVENT_BUS_NAME;
    if (!busName) throw new Error('EVENT_BUS_NAME is not set');
    this.eventBridge ??= new EventBridgeClient({});
    const out = await this.eventBridge.send(new PutEventsCommand({
      Entries: [{ Source: IDENTITY_EVENT_SOURCE, DetailType: detail.eventType, Detail: JSON.stringify(detail), EventBusName: busName }],
    }));
    if (out.FailedEntryCount) throw new Error(`StaffStatusChanged not accepted: ${out.Entries?.[0]?.ErrorCode ?? 'unknown'}`);
  }
}
