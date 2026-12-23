import { Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { academicFlagOn, newOutboxItem, zonedMidnightUtc, type OutboxItem } from '@app/common-utils';
import { ABSENCE_AUTO_NOTICE_DEFAULT_SEND_AT, type AttendancePolicy } from '@aibrains/shared-types';
import type { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../../common/entities/base.entity';
import type { Student } from '../../common/entities/student.entity';
import type { SchoolAttendance } from '../../common/entities/school-attendance.entity';
import { AbsenceRegister } from '../absence-register';
import { systemSendId, type SystemMessagesService } from '../system/system-messages.service';

export const ABSENCE_AUTO_NOTICE = 'ABSENCE_AUTO_NOTICE';
export const ABSENCE_NOTICE_SOURCE = 'attendance.absence_notice';
export const ABSENCE_CORRECTION_SOURCE = 'attendance.absence_correction';

export interface AbsenceAutoNoticeEntity extends BaseEntity {
  entityType: 'ABSENCE_AUTO_NOTICE';
  schoolId: string;
  enabled: boolean;
  sendAt: string;
}

export interface AbsenceAutoNoticePayload extends Record<string, unknown> {
  schoolId: string;
  date: string;
  /** The instant the notices go: the school's send time on `date`. */
  sendAt: string;
  /** The date as the family reads it, in the school's calendar. */
  displayDate: string;
  studentIds: string[];
  /** The register rule's inputs, read with the saver's context (the worker has no token for identity). */
  schoolWeek: number[];
  mode?: AttendancePolicy;
}

export function absenceAutoNoticeOn(tenantId: string): Promise<boolean> {
  return academicFlagOn('acadAbsenceAutoNotify', tenantId);
}

/** The school's send time on `date` (`HH:MM` in `timeZone`), as an ISO instant. */
export function sendInstant(date: string, sendAt: string, timeZone: string | null | undefined): string {
  const [h, m] = (/^([01]\d|2[0-3]):([0-5]\d)$/.test(sendAt) ? sendAt : ABSENCE_AUTO_NOTICE_DEFAULT_SEND_AT).split(':').map(Number);
  return new Date(Date.parse(zonedMidnightUtc(date, timeZone)) + (h * 60 + m) * 60_000).toISOString();
}

/**
 * The outbox item for one save. Before the send time the id is the save's
 * students, so saving the same register again adds nothing; after it each save
 * is its own item (the late arrival or late mark it carries must be looked at).
 */
export function absenceAutoNoticeItem(tenantId: string, payload: AbsenceAutoNoticePayload, now: Date = new Date()): OutboxItem<AbsenceAutoNoticePayload> {
  const early = now.getTime() < Date.parse(payload.sendAt);
  const id = early
    ? createHash('sha256').update([tenantId, payload.schoolId, payload.date, ...[...payload.studentIds].sort()].join('\u0000')).digest('hex').slice(0, 32)
    : undefined;
  const item = newOutboxItem<AbsenceAutoNoticePayload>(tenantId, ABSENCE_AUTO_NOTICE, payload, now, id);
  const due = early ? payload.sendAt : item.nextAttemptAt;
  return { ...item, nextAttemptAt: due, gsi15sk: due };
}

export interface AbsenceAutoNoticeOutcome { notices: number; corrections: number }

/**
 * #2498 — at the send time, tells the family of each student still absent,
 * whose register is final, in the app inbox and by push (quiet hours and each
 * family's settings apply in the push channel). Marks are read as they stand
 * then, so a mark corrected before the send time sends nothing. A student
 * marked present after their notice went out gets one correction. The dedupe
 * key is the student and the day, so a student is told at most once a day,
 * and corrected at most once, however many saves there were.
 */
export class AbsenceAutoNoticeHandler {
  private readonly logger = new Logger(AbsenceAutoNoticeHandler.name);

  constructor(
    private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getItem' | 'batchGetItems' | 'queryGSI'>,
    private readonly systemMessages: Pick<SystemMessagesService, 'send'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Replaced in tests. */
  registerFor = (p: AbsenceAutoNoticePayload): Pick<AbsenceRegister, 'finalFor'> =>
    new AbsenceRegister(this.ddb, { schoolWeek: async () => p.schoolWeek, mode: async () => p.mode });

  async handle(item: OutboxItem): Promise<AbsenceAutoNoticeOutcome | 'skipped'> {
    const p = item.payload as Partial<AbsenceAutoNoticePayload>;
    if (!p.schoolId || !p.date || !p.sendAt || !p.displayDate || !Array.isArray(p.studentIds) || !Array.isArray(p.schoolWeek)) {
      this.logger.error({ action: 'absence.auto_notice.malformed', outboxKey: item.entityKey });
      return 'skipped';
    }
    const { tenantId } = item;
    const { schoolId, date, displayDate } = p;
    if (Date.parse(p.sendAt) > this.now().getTime()) throw new Error(`scheduled for ${p.sendAt}, not due`);
    if (!(await absenceAutoNoticeOn(tenantId))) return 'skipped';
    const client = this.ddb.getSystemClient();
    const settings = await this.ddb.getItem<AbsenceAutoNoticeEntity>(client, tenantId, EntityKeyBuilder.absenceAutoNotice(schoolId));
    if (settings?.enabled !== true) return 'skipped';

    const ids = [...new Set(p.studentIds)];
    const key = (entityKey: string) => ({ tenantId, entityKey });
    const [students, days] = await Promise.all([
      this.ddb.batchGetItems<Student>(client, ids.map((id) => key(EntityKeyBuilder.student(id)))),
      this.ddb.batchGetItems<SchoolAttendance>(client, ids.map((id) => key(EntityKeyBuilder.schoolAttendance(date, id)))),
    ]);
    const byId = new Map(students.filter((s) => s.status !== 'inactive').map((s) => [s.studentId, s]));
    const status = new Map(days.filter((d) => d.schoolId === schoolId).map((d) => [d.studentId, d.status]));
    const absent = ids.filter((id) => byId.has(id) && status.get(id) === 'absent');
    const arrived = ids.filter((id) => byId.has(id) && status.get(id) === 'present');

    const context = { tenantId, userId: 'system:absence-auto-notice', jwtToken: '' } as RequestContext;
    const register = this.registerFor(p as AbsenceAutoNoticePayload);
    const final = absent.length ? await register.finalFor(client, schoolId, date, absent, context) : new Set<string>();

    const told = arrived.length
      ? new Set((await this.ddb.batchGetItems<{ sendId: string }>(client, arrived.map((id) => key(EntityKeyBuilder.systemMessage(schoolId, systemSendId(tenantId, schoolId, ABSENCE_NOTICE_SOURCE, `${date}:${id}`))))))
        .map((m) => m.sendId))
      : new Set<string>();

    const out: AbsenceAutoNoticeOutcome = { notices: 0, corrections: 0 };
    let failed = 0;
    const send = async (studentId: string, source: string, title: string, body: string): Promise<boolean> => {
      const recipients = familyOf(byId.get(studentId)!);
      if (!recipients.length) return false;
      try {
        const r = await this.systemMessages.send({ tenantId }, {
          schoolId, source, dedupeKey: `${date}:${studentId}`, category: 'attendance',
          recipients, title, body, channels: ['in_app', 'push'],
        });
        return r.status === 'queued';
      } catch (err) {
        failed++;
        this.logger.warn({ action: 'absence.auto_notice.send_failed', source, error: err instanceof Error ? err.message : 'unknown' });
        return false;
      }
    };
    for (const id of absent.filter((s) => final.has(s))) {
      if (await send(id, ABSENCE_NOTICE_SOURCE, 'Absence notice', absenceNoticeText(byId.get(id)!, displayDate))) out.notices++;
    }
    for (const id of arrived.filter((s) => told.has(systemSendId(tenantId, schoolId, ABSENCE_NOTICE_SOURCE, `${date}:${s}`)))) {
      if (await send(id, ABSENCE_CORRECTION_SOURCE, 'Attendance update', absenceCorrectionText(byId.get(id)!, displayDate))) out.corrections++;
    }
    if (failed) throw new Error(`${failed} family messages could not be queued`);
    this.logger.log({ action: 'absence.auto_notice.sent', ...out, held: absent.length - final.size });
    return out;
  }
}

/** The student's guardians who have the app and may be contacted. */
export function familyOf(student: Pick<Student, 'guardians'>): string[] {
  return [...new Set((student.guardians ?? []).filter((g) => g.userId && !g.contactRestricted).map((g) => `guardian:${g.userId}`))].sort();
}

export function absenceNoticeText(student: Pick<Student, 'firstName'>, displayDate: string): string {
  return `${student.firstName} was marked absent from school on ${displayDate}. If this is not right, please contact the school.`;
}

export function absenceCorrectionText(student: Pick<Student, 'firstName'>, displayDate: string): string {
  return `${student.firstName} has been marked present at school on ${displayDate}. Please ignore the earlier absence notice.`;
}
