import { Logger } from '@nestjs/common';
import { academicFlagOn, newOutboxItem, zonedMidnightUtc, type OutboxItem } from '@app/common-utils';
import { INQUIRY_OPEN_STAGES } from '@aibrains/shared-types';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { SystemMessagesService } from '../messaging/system/system-messages.service';
import { InquiryKeys } from './inquiry-rules';
import type { Inquiry } from './inquiries.service';

export const INQUIRY_FOLLOW_UP = 'INQUIRY_FOLLOW_UP';
export const FOLLOW_UP_SOURCE = 'inquiries.follow_up';
/** The reminder lands at this hour of the follow-up day, on the school's clock. */
export const FOLLOW_UP_LOCAL_HOUR = 8;

export interface InquiryFollowUpPayload extends Record<string, unknown> {
  schoolId: string;
  inquiryId: string;
  followUpOn: string;
  dueAt: string;
}

export function followUpDueAt(followUpOn: string, timeZone: string | null | undefined): string {
  return new Date(Date.parse(zonedMidnightUtc(followUpOn, timeZone)) + FOLLOW_UP_LOCAL_HOUR * 3_600_000).toISOString();
}

/** The outbox item that reminds the assigned staff member on the follow-up day (the sweep runs every five minutes). */
export function inquiryFollowUpItem(tenantId: string, payload: InquiryFollowUpPayload, now: Date = new Date()): OutboxItem<InquiryFollowUpPayload> {
  const item = newOutboxItem<InquiryFollowUpPayload>(tenantId, INQUIRY_FOLLOW_UP, payload, now);
  return { ...item, nextAttemptAt: payload.dueAt, gsi15sk: payload.dueAt };
}

/**
 * #1938 — reminds the staff member assigned to an inquiry on its follow-up day,
 * judged from the inquiry as it stands then: a lead that was closed, moved to
 * another day (the new day has its own item) or left unassigned gets nothing.
 * One in-app message per inquiry and day (the messaging dedupe key), so a
 * retried delivery never sends twice. The message names the child's given name
 * and the grade sought only; the guardian's contact stays on the inquiry.
 */
export class InquiryFollowUpHandler {
  private readonly logger = new Logger(InquiryFollowUpHandler.name);

  constructor(
    private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getItem'>,
    private readonly messages: Pick<SystemMessagesService, 'send'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(item: OutboxItem): Promise<'reminded' | 'skipped'> {
    const p = item.payload as Partial<InquiryFollowUpPayload>;
    if (!p.schoolId || !p.inquiryId || !p.followUpOn || !p.dueAt) {
      this.logger.error({ action: 'inquiries.follow_up.malformed', outboxKey: item.entityKey });
      return 'skipped';
    }
    if (Date.parse(p.dueAt) > this.now().getTime()) throw new Error(`due at ${p.dueAt}, not yet`);
    if (!(await academicFlagOn('acadInquiryReminders', item.tenantId))) return 'skipped';
    const lead = await this.ddb.getItem<Inquiry>(this.ddb.getSystemClient(), item.tenantId, InquiryKeys.inquiry(p.schoolId, p.inquiryId));
    if (!lead || !INQUIRY_OPEN_STAGES.includes(lead.stage) || lead.nextFollowUpOn !== p.followUpOn || !lead.assignedStaffId) {
      this.logger.log({ action: 'inquiries.follow_up.skipped', inquiryId: p.inquiryId });
      return 'skipped';
    }
    const sent = await this.messages.send({ tenantId: item.tenantId }, {
      schoolId: p.schoolId,
      source: FOLLOW_UP_SOURCE,
      dedupeKey: `${p.inquiryId}:${p.followUpOn}`,
      category: 'reminder',
      recipients: [`staff:${lead.assignedStaffId}`],
      title: 'Admissions follow-up due today',
      body: `Follow up today on the inquiry for ${lead.child.givenName} (grade ${lead.gradeSought}).`.slice(0, 1000),
      link: `/admissions/inquiries/${p.inquiryId}`,
      channels: ['in_app'],
    });
    this.logger.log({ action: 'inquiries.follow_up.sent', inquiryId: p.inquiryId, status: sent.status });
    return 'reminded';
  }
}
