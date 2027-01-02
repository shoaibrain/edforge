import { Logger } from '@nestjs/common';
import {
  academicFlagOn,
  detailSignatureValid,
  IDENTITY_EVENT_SOURCE,
  JOB_CONTEXT_MAX_AGE_MS,
  recordCoreMetric,
  STAFF_LEAVE_DECIDED_DETAIL_TYPE,
  type StaffLeaveDecidedDetail,
} from '@app/common-utils';
import type { SystemMessagesService } from './system/system-messages.service';

export interface StaffLeaveDecidedEnvelope {
  source: string;
  'detail-type': string;
  detail: unknown;
}

export function isStaffLeaveDecidedEvent(event: unknown): event is StaffLeaveDecidedEnvelope {
  const e = event as StaffLeaveDecidedEnvelope | null;
  return !!e && e.source === IDENTITY_EVENT_SOURCE && e['detail-type'] === STAFF_LEAVE_DECIDED_DETAIL_TYPE;
}

const WORDS = {
  approved: { title: 'Leave approved', body: 'Your leave request was approved. Open Leave to see it.' },
  declined: { title: 'Leave declined', body: 'Your leave request was declined. Open Leave to see why.' },
} as const;

/** Tells a staff member their leave was approved or declined (acadLeaveNotice, off by default). */
export class StaffLeaveNotice {
  private readonly logger = new Logger(StaffLeaveNotice.name);

  constructor(private readonly systemMessages: Pick<SystemMessagesService, 'send'>, private readonly env: NodeJS.ProcessEnv = process.env) {}

  async handle(event: StaffLeaveDecidedEnvelope, now: Date = new Date()): Promise<'refused' | 'off' | 'queued' | 'duplicate' | 'disabled'> {
    const d = event.detail as Partial<StaffLeaveDecidedDetail> | null;
    const key = this.env.JOB_CONTEXT_KEY;
    if (!key) throw new Error('JOB_CONTEXT_KEY is not set');
    const wellFormed = !!d && !!d.tenantId && !!d.schoolId && !!d.staffId && !!d.leaveId && !!d.timestamp
      && (d.decision === 'approved' || d.decision === 'declined');
    const age = wellFormed ? now.getTime() - Date.parse(d.timestamp!) : NaN;
    if (!wellFormed || !detailSignatureValid(d as Record<string, unknown>, key) || !(age >= -60_000 && age <= JOB_CONTEXT_MAX_AGE_MS)) {
      this.logger.warn({ action: 'staff_leave_notice.refused' });
      recordCoreMetric('AcademicsEventRefused', { service: 'academics', event: STAFF_LEAVE_DECIDED_DETAIL_TYPE, reason: 'invalid' });
      return 'refused';
    }
    const detail = d as StaffLeaveDecidedDetail;
    // The signature covers the tenant, so it is the verified one.
    const context = { tenantId: detail.tenantId };
    if (!(await academicFlagOn('acadLeaveNotice', context.tenantId))) return 'off';
    const sent = await this.systemMessages.send(context, {
      schoolId: detail.schoolId, source: 'staff_leave.decided', dedupeKey: `${detail.leaveId}:${detail.decision}`,
      category: 'general', recipients: [`staff:${detail.staffId}`], ...WORDS[detail.decision], link: '/people/leave', channels: ['in_app', 'push'],
    });
    return sent.status;
  }
}
