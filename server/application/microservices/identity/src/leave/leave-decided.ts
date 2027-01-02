import { Logger } from '@nestjs/common';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import {
  IDENTITY_EVENT_SOURCE,
  recordCoreMetric,
  signDetail,
  STAFF_LEAVE_DECIDED_DETAIL_TYPE,
  type OutboxItem,
  type StaffLeaveDecidedDetail,
} from '@app/common-utils';

export const STAFF_LEAVE_DECIDED = 'STAFF_LEAVE_DECIDED';

export type StaffLeaveDecidedPayload = Pick<StaffLeaveDecidedDetail, 'schoolId' | 'staffId' | 'leaveId' | 'decision'> & Record<string, unknown>;

/** Puts a signed `StaffLeaveDecided` on the bus; a rejected publish throws, so the outbox retries it. */
export class StaffLeaveDecidedPublisher {
  private readonly logger = new Logger(StaffLeaveDecidedPublisher.name);

  constructor(private readonly env: NodeJS.ProcessEnv = process.env, private eventBridge?: EventBridgeClient) {}

  async handle(item: OutboxItem): Promise<StaffLeaveDecidedDetail | undefined> {
    const p = item.payload as Partial<StaffLeaveDecidedPayload>;
    if (!p?.schoolId || !p.staffId || !p.leaveId || !p.decision) {
      this.logger.error({ action: 'staff_leave_decided.malformed', outboxKey: item.entityKey });
      return undefined;
    }
    const busName = this.env.EVENT_BUS_NAME;
    if (!busName) throw new Error('EVENT_BUS_NAME is not set');
    const detail = signDetail(
      {
        eventType: STAFF_LEAVE_DECIDED_DETAIL_TYPE, timestamp: new Date().toISOString(), tenantId: item.tenantId,
        schoolId: p.schoolId, staffId: p.staffId, leaveId: p.leaveId, decision: p.decision,
      },
      this.env.JOB_CONTEXT_KEY,
    ) as StaffLeaveDecidedDetail;
    this.eventBridge ??= new EventBridgeClient({});
    const out = await this.eventBridge.send(new PutEventsCommand({
      Entries: [{ Source: IDENTITY_EVENT_SOURCE, DetailType: STAFF_LEAVE_DECIDED_DETAIL_TYPE, Detail: JSON.stringify(detail), EventBusName: busName }],
    }));
    if (out.FailedEntryCount) {
      recordCoreMetric('StaffLeaveDecidedPublishFailed', { Service: 'identity' });
      throw new Error(`StaffLeaveDecided not accepted: ${out.Entries?.[0]?.ErrorCode ?? 'unknown'}`);
    }
    return detail;
  }
}
