import { Logger } from '@nestjs/common';
import { newOutboxItem, type OutboxItem } from '@app/common-utils';
import type { SystemMessagesService } from './system/system-messages.service';

export const ABSENCE_WHATSAPP_QUEUE = 'ABSENCE_WHATSAPP_QUEUE';

export interface AbsenceWhatsappPayload extends Record<string, unknown> {
  schoolId: string;
  sendId: string;
  /** One entry per absent student: the text names the child, so it is fixed at send time. */
  families: Array<{ studentId: string; text: string }>;
}

/** The outbox item that puts the families on the WhatsApp tap queue, written in the absence send's own transaction. */
export function absenceWhatsappItem(tenantId: string, payload: AbsenceWhatsappPayload, now: Date = new Date()): OutboxItem<AbsenceWhatsappPayload> {
  return newOutboxItem<AbsenceWhatsappPayload>(tenantId, ABSENCE_WHATSAPP_QUEUE, payload, now);
}

/**
 * Queues each family, one system message per student. The dedupe key
 * `{sendId}:{studentId}` makes a retry safe, so a failure for any family throws
 * after the rest were tried and the outbox redelivers the item.
 */
export class AbsenceWhatsappHandler {
  private readonly logger = new Logger(AbsenceWhatsappHandler.name);

  constructor(private readonly systemMessages: Pick<SystemMessagesService, 'send'>) {}

  async handle(item: OutboxItem): Promise<number> {
    const p = item.payload as Partial<AbsenceWhatsappPayload>;
    if (!p.schoolId || !p.sendId || !Array.isArray(p.families)) {
      this.logger.error({ action: 'absence.whatsapp.malformed', outboxKey: item.entityKey });
      return 0;
    }
    let queued = 0;
    let failed = 0;
    for (const f of p.families) {
      try {
        const r = await this.systemMessages.send({ tenantId: item.tenantId }, {
          schoolId: p.schoolId, source: 'attendance.absence_text', dedupeKey: `${p.sendId}:${f.studentId}`, category: 'attendance',
          recipients: [`family:${f.studentId}`], title: 'Absence notice', body: f.text, channels: ['whatsapp'],
        });
        if (r.status === 'queued') queued++;
      } catch (err) {
        failed++;
        this.logger.warn({ action: 'absence.whatsapp.family_failed', sendId: p.sendId, error: err instanceof Error ? err.message : 'unknown' });
      }
    }
    if (failed) throw new Error(`${failed} of ${p.families.length} families could not be queued`);
    return queued;
  }
}
