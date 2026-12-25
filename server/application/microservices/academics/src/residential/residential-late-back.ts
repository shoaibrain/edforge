/**
 * #2439 — a boarder on a pass who is not back by the expected return. The exit
 * writes one outbox item due then; if the pass is still `out`, the residence's
 * wardens and the guardians are told once (in-app, then push under quiet
 * hours) and the pass is stamped `lateNoticeAt`.
 */
import { Logger } from '@nestjs/common';
import { academicFlagOn, newOutboxItem, type OutboxItem } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { SystemMessagesService } from '../messaging/system/system-messages.service';
import { guardianRecipients } from '../messaging/family-recipients';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';

export const RESIDENTIAL_LATE_BACK = 'RESIDENTIAL_LATE_BACK';
export const LATE_BACK_SOURCE = 'residential.late_back';

export interface LateBackPayload extends Record<string, unknown> { schoolId: string; leaveId: string; dueAt: string }

export function lateBackItem(tenantId: string, payload: LateBackPayload, now: Date = new Date()): OutboxItem<LateBackPayload> {
  const item = newOutboxItem<LateBackPayload>(tenantId, RESIDENTIAL_LATE_BACK, payload, now, `late-back:${payload.leaveId}`);
  return { ...item, nextAttemptAt: payload.dueAt, gsi15sk: payload.dueAt };
}

interface Pass { studentId: string; residenceId: string; status: string; lateNoticeAt?: string }

export class ResidentialLateBackHandler {
  private readonly logger = new Logger(ResidentialLateBackHandler.name);

  constructor(
    private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getItem' | 'updateItem'>,
    private readonly messages: Pick<SystemMessagesService, 'send'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(item: OutboxItem): Promise<'told' | 'skipped'> {
    const p = item.payload as Partial<LateBackPayload>;
    if (!p.schoolId || !p.leaveId || !p.dueAt) {
      this.logger.error({ action: 'residential.late_back.malformed', outboxKey: item.entityKey });
      return 'skipped';
    }
    if (Date.parse(p.dueAt) > this.now().getTime()) throw new Error(`due at ${p.dueAt}, not yet`);
    if (!(await academicFlagOn('acadResidentialLateBack', item.tenantId))) return 'skipped';
    const client = this.ddb.getSystemClient();
    const key = `RES_LEAVE#${p.schoolId}#${p.leaveId}`;
    const pass = await this.ddb.getItem<Pass>(client, item.tenantId, key);
    if (!pass || pass.status !== 'out' || pass.lateNoticeAt) return 'skipped';
    const [student, residence] = await Promise.all([
      this.ddb.getItem<Student>(client, item.tenantId, EntityKeyBuilder.student(pass.studentId)),
      this.ddb.getItem<{ wardenStaffIds?: string[] }>(client, item.tenantId, `RESIDENCE#${p.schoolId}#${pass.residenceId}`),
    ]);
    const recipients = [
      ...(residence?.wardenStaffIds ?? []).map((id) => `staff:${id}`),
      ...(student ? guardianRecipients(student, p.schoolId) : []),
    ];
    if (!recipients.length) {
      this.logger.warn({ action: 'residential.late_back.no_recipients', leaveId: p.leaveId });
      return 'skipped';
    }
    const name = student?.firstName ?? 'A boarder';
    const sent = await this.messages.send({ tenantId: item.tenantId }, {
      schoolId: p.schoolId,
      source: LATE_BACK_SOURCE,
      dedupeKey: p.leaveId,
      category: 'reminder',
      recipients,
      title: `${name} is not back yet`.slice(0, 120),
      body: `${name} was due back from a residence pass and has not been recorded as returned.`.slice(0, 1000),
      channels: ['in_app', 'push'],
    });
    await this.ddb.updateItem(client, item.tenantId, key, 'SET lateNoticeAt = :at', { ':at': this.now().toISOString(), ':out': 'out' }, '#s = :out', { '#s': 'status' })
      .catch((err: unknown) => this.logger.warn({ action: 'residential.late_back.not_stamped', leaveId: p.leaveId, error: (err as Error).name }));
    this.logger.log({ action: 'residential.late_back.sent', leaveId: p.leaveId, status: sent.status });
    return 'told';
  }
}
