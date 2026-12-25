/**
 * #2439 — a boarder on a pass who is not back. A safety alert, so it goes
 * through quiet hours: the residence's wardens at the expected return, then the
 * unrestricted guardians an hour later (the out-pass design: due 5 PM, the
 * parent at 6 PM) unless the student was marked back or the pass extended.
 * Each is told once, and whoever was alerted hears "back safely" at the return.
 */
import { Logger } from '@nestjs/common';
import { academicFlagOn, newOutboxItem, type OutboxItem } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { SystemMessagesService } from '../messaging/system/system-messages.service';
import { guardianRecipients } from '../messaging/family-recipients';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';

export const RESIDENTIAL_LATE_BACK = 'RESIDENTIAL_LATE_BACK';
export const RESIDENTIAL_BACK_SAFE = 'RESIDENTIAL_BACK_SAFE';
export const LATE_BACK_SOURCE = 'residential.late_back';
export const BACK_SAFE_SOURCE = 'residential.back_safe';
export const FAMILY_GRACE_MS = 60 * 60_000;

export interface LateBackPayload extends Record<string, unknown> {
  schoolId: string; leaveId: string; stage: 'warden' | 'family'; expectedReturn: string; dueAt: string;
}
export interface BackSafePayload extends Record<string, unknown> { schoolId: string; leaveId: string }

/** The two checks of one expected return; an extended pass writes its own. */
export function lateBackItems(tenantId: string, pass: { schoolId: string; leaveId: string; expectedReturn: string }, now: Date = new Date()): OutboxItem<LateBackPayload>[] {
  return (['warden', 'family'] as const).map((stage) => {
    const dueAt = new Date(Date.parse(pass.expectedReturn) + (stage === 'family' ? FAMILY_GRACE_MS : 0)).toISOString();
    const item = newOutboxItem<LateBackPayload>(tenantId, RESIDENTIAL_LATE_BACK,
      { schoolId: pass.schoolId, leaveId: pass.leaveId, stage, expectedReturn: pass.expectedReturn, dueAt }, now, `late-back:${pass.leaveId}:${stage}:${pass.expectedReturn}`);
    return { ...item, nextAttemptAt: dueAt, gsi15sk: dueAt };
  });
}

export const backSafeItem = (tenantId: string, payload: BackSafePayload, now: Date = new Date()): OutboxItem<BackSafePayload> =>
  newOutboxItem<BackSafePayload>(tenantId, RESIDENTIAL_BACK_SAFE, payload, now, `back-safe:${payload.leaveId}`);

interface Pass { studentId: string; residenceId: string; status: string; expectedReturn: string; lateNoticeAt?: string; familyLateNoticeAt?: string }

export class ResidentialLateBackHandler {
  private readonly logger = new Logger(ResidentialLateBackHandler.name);

  constructor(
    private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getItem' | 'updateItem'>,
    private readonly messages: Pick<SystemMessagesService, 'send'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(item: OutboxItem): Promise<'told' | 'skipped'> {
    const p = item.payload as Partial<LateBackPayload>;
    if (!p.schoolId || !p.leaveId || !p.stage || !p.expectedReturn || !p.dueAt) {
      this.logger.error({ action: 'residential.late_back.malformed', outboxKey: item.entityKey });
      return 'skipped';
    }
    if (Date.parse(p.dueAt) > this.now().getTime()) throw new Error(`due at ${p.dueAt}, not yet`);
    if (!(await academicFlagOn('acadResidentialLateBack', item.tenantId))) return 'skipped';
    const pass = await this.pass(item.tenantId, p.schoolId, p.leaveId);
    if (!pass || pass.status !== 'out' || pass.expectedReturn !== p.expectedReturn) return 'skipped';
    const { name, recipients } = await this.who(item.tenantId, p.schoolId, pass, p.stage);
    if (!recipients.length) {
      this.logger.warn({ action: 'residential.late_back.no_recipients', leaveId: p.leaveId, stage: p.stage });
      return 'skipped';
    }
    // Stamped first, so a return recorded meanwhile is refused and re-read, and "back safely" is not lost.
    const field = p.stage === 'warden' ? 'lateNoticeAt' : 'familyLateNoticeAt';
    const at = this.now().toISOString();
    try {
      await this.ddb.updateItem(this.ddb.getSystemClient(), item.tenantId, `RES_LEAVE#${p.schoolId}#${p.leaveId}`,
        `SET ${field} = :at, updatedAt = :at`, { ':at': at, ':out': 'out' }, '#s = :out', { '#s': 'status' });
    } catch (err) {
      if ((err as Error).name === 'ConditionalCheckFailedException') return 'skipped';
      throw err;
    }
    await this.send(item.tenantId, p.schoolId, LATE_BACK_SOURCE, `${p.leaveId}:${p.stage}:${p.expectedReturn}`, recipients,
      `${name} is not back yet`, `${name} was due back from a residence pass and has not been recorded as returned.`);
    return 'told';
  }

  /** To those who were alerted, and nobody else. */
  async backSafe(item: OutboxItem): Promise<'told' | 'skipped'> {
    const p = item.payload as Partial<BackSafePayload>;
    if (!p.schoolId || !p.leaveId) return 'skipped';
    if (!(await academicFlagOn('acadResidentialLateBack', item.tenantId))) return 'skipped';
    const pass = await this.pass(item.tenantId, p.schoolId, p.leaveId);
    if (!pass || pass.status !== 'returned') return 'skipped';
    const stages = [...(pass.lateNoticeAt ? ['warden' as const] : []), ...(pass.familyLateNoticeAt ? ['family' as const] : [])];
    const told = await Promise.all(stages.map((stage) => this.who(item.tenantId, p.schoolId!, pass, stage)));
    const recipients = told.flatMap((t) => t.recipients);
    if (!recipients.length) return 'skipped';
    const name = told[0].name;
    await this.send(item.tenantId, p.schoolId, BACK_SAFE_SOURCE, p.leaveId, recipients, `${name} is back safely`, `${name} has been recorded as back at the residence.`);
    return 'told';
  }

  private pass(tenantId: string, schoolId: string, leaveId: string): Promise<Pass | null> {
    return this.ddb.getItem<Pass>(this.ddb.getSystemClient(), tenantId, `RES_LEAVE#${schoolId}#${leaveId}`);
  }

  private async who(tenantId: string, schoolId: string, pass: Pass, stage: 'warden' | 'family'): Promise<{ name: string; recipients: string[] }> {
    const client = this.ddb.getSystemClient();
    const [student, residence] = await Promise.all([
      this.ddb.getItem<Student>(client, tenantId, EntityKeyBuilder.student(pass.studentId)),
      this.ddb.getItem<{ wardenStaffIds?: string[] }>(client, tenantId, `RESIDENCE#${schoolId}#${pass.residenceId}`),
    ]);
    const recipients = stage === 'warden'
      ? (residence?.wardenStaffIds ?? []).map((id) => `staff:${id}`)
      : student ? guardianRecipients(student, schoolId) : [];
    return { name: student?.firstName ?? 'A boarder', recipients };
  }

  private async send(tenantId: string, schoolId: string, source: string, dedupeKey: string, recipients: string[], title: string, body: string): Promise<void> {
    const sent = await this.messages.send({ tenantId }, {
      schoolId, source, dedupeKey, category: 'reminder', recipients,
      title: title.slice(0, 120), body: body.slice(0, 1000),
      // A safety alert: the push is not held over quiet hours.
      timeCritical: true, channels: ['in_app', 'push'],
    });
    this.logger.log({ action: `${source}.sent`, dedupeKey, status: sent.status });
  }
}
