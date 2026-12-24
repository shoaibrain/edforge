import { Logger } from '@nestjs/common';
import { newOutboxItem, type OutboxItem } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { renderAbsenceText } from './messaging-common';
import type { SystemMessagesService } from './system/system-messages.service';
import { studentIsCurrent } from './family-recipients';

export const ABSENCE_WHATSAPP_QUEUE = 'ABSENCE_WHATSAPP_QUEUE';

export interface AbsenceWhatsappPayload extends Record<string, unknown> {
  schoolId: string;
  sendId: string;
  date: string;
  /** Calendar-formatted date for `{date}` substitution (e.g. BS date for BS tenants). */
  displayDate?: string;
  /** The school's template; the child's name is filled in by the handler, so the row holds no child data beyond ids. */
  body: string;
  studentIds: string[];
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

  constructor(private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'batchGetItems'>, private readonly systemMessages: Pick<SystemMessagesService, 'send'>) {}

  async handle(item: OutboxItem): Promise<number> {
    const p = item.payload as Partial<AbsenceWhatsappPayload>;
    if (!p.schoolId || !p.sendId || typeof p.body !== 'string' || typeof p.date !== 'string' || !Array.isArray(p.studentIds)) {
      this.logger.error({ action: 'absence.whatsapp.malformed', outboxKey: item.entityKey });
      return 0;
    }
    const students = new Map((await this.ddb.batchGetItems<Student>(this.ddb.getSystemClient(), p.studentIds.map((id) => ({ tenantId: item.tenantId, entityKey: EntityKeyBuilder.student(id) })))).map((s) => [s.studentId, s]));
    const displayDate = p.displayDate ?? p.date!;
    const families = p.studentIds.filter((id) => students.has(id) && studentIsCurrent(students.get(id)!, p.schoolId)).map((studentId) => ({ studentId, text: renderAbsenceText(p.body!, students.get(studentId)!, displayDate) }));
    let queued = 0;
    let failed = 0;
    for (const f of families) {
      try {
        const r = await this.systemMessages.send({ tenantId: item.tenantId }, {
          schoolId: p.schoolId, source: 'attendance.absence_text', dedupeKey: `${p.sendId}:${f.studentId}`, category: 'attendance',
          recipients: [`family:${f.studentId}`], title: 'Absence notice', body: f.text, channels: ['whatsapp'], studentId: f.studentId,
        });
        if (r.status === 'queued') queued++;
      } catch (err) {
        failed++;
        this.logger.warn({ action: 'absence.whatsapp.family_failed', sendId: p.sendId, error: err instanceof Error ? err.message : 'unknown' });
      }
    }
    if (failed) throw new Error(`${failed} of ${families.length} families could not be queued`);
    return queued;
  }
}
