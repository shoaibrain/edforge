/**
 * #2434 — the Missing ladder. A safety alert, so it goes through quiet hours:
 * the bus crew at once, the office after 5 minutes, the principal after 10 and
 * the unrestricted guardians after 20, unless the case is closed first. Each is
 * told once, and whoever was alerted hears when it closes.
 */
import { Logger } from '@nestjs/common';
import { academicFlagOn, newOutboxItem, type OutboxItem } from '@app/common-utils';
import type { MissingCaseResponseDto } from '@aibrains/shared-types';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { SystemMessagesService } from '../messaging/system/system-messages.service';
import { guardianRecipients } from '../messaging/family-recipients';
import { identityStaffRoles, type StaffRolesRead } from '../record-documents/paper-expiry-warning';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';

export const TRANSPORT_MISSING_STEP = 'TRANSPORT_MISSING_STEP';
export const TRANSPORT_MISSING_CLOSED = 'TRANSPORT_MISSING_CLOSED';
export const MISSING_SOURCE = 'transport.missing';
export const MISSING_CLOSED_SOURCE = 'transport.missing_closed';

type Step = MissingCaseResponseDto['steps'][number]['who'];
export const LADDER_MINUTES: Record<Step, number> = { crew: 0, office: 5, principal: 10, family: 20 };
const STEPS = Object.keys(LADDER_MINUTES) as Step[];

export const MissingKeys = {
  one: (schoolId: string, caseId: string) => `TRANSPORT_MISSING#${schoolId}#${caseId}`,
  prefix: (schoolId: string) => `TRANSPORT_MISSING#${schoolId}#`,
  open: (schoolId: string, studentId: string) => `TRANSPORT_MISSING_OPEN#${schoolId}#${studentId}`,
};

export type MissingCaseRow = {
  tenantId: string; entityKey: string; entityType: 'TRANSPORT_MISSING';
  schoolId: string; caseId: string; studentId: string; tripId: string; routeId: string;
  status: 'open' | 'closed'; raisedAt: string; raisedBy: string; updatedAt: string; crewStaffIds: string[];
  note?: string; outcome?: MissingCaseResponseDto['outcome']; closeNote?: string; closedAt?: string; closedBy?: string;
} & Partial<Record<`${Step}NotifiedAt`, string>>;

export interface MissingStepPayload extends Record<string, unknown> { schoolId: string; caseId: string; step: Step; dueAt: string }
export interface MissingClosedPayload extends Record<string, unknown> { schoolId: string; caseId: string }

export const dueAt = (raisedAt: string, step: Step): string => new Date(Date.parse(raisedAt) + LADDER_MINUTES[step] * 60_000).toISOString();

export function missingStepItems(tenantId: string, row: Pick<MissingCaseRow, 'schoolId' | 'caseId' | 'raisedAt'>): OutboxItem<MissingStepPayload>[] {
  return STEPS.map((step) => {
    const at = dueAt(row.raisedAt, step);
    const item = newOutboxItem<MissingStepPayload>(tenantId, TRANSPORT_MISSING_STEP, { schoolId: row.schoolId, caseId: row.caseId, step, dueAt: at }, new Date(row.raisedAt), `missing:${row.caseId}:${step}`);
    return { ...item, nextAttemptAt: at, gsi15sk: at };
  });
}

export const missingClosedItem = (tenantId: string, payload: MissingClosedPayload): OutboxItem<MissingClosedPayload> =>
  newOutboxItem<MissingClosedPayload>(tenantId, TRANSPORT_MISSING_CLOSED, payload, new Date(), `missing-closed:${payload.caseId}`);

export const missingResponse = (row: MissingCaseRow): MissingCaseResponseDto => ({
  caseId: row.caseId, schoolId: row.schoolId, studentId: row.studentId, tripId: row.tripId, routeId: row.routeId,
  status: row.status, raisedAt: row.raisedAt, ...(row.note && { note: row.note }),
  steps: STEPS.map((who) => ({ who, dueAt: dueAt(row.raisedAt, who), ...(row[`${who}NotifiedAt`] && { notifiedAt: row[`${who}NotifiedAt`] }) })),
  ...(row.outcome && { outcome: row.outcome }), ...(row.closeNote && { closeNote: row.closeNote }), ...(row.closedAt && { closedAt: row.closedAt }),
});

/** Identity's staff role for the steps that go to a post rather than a named person. */
const STEP_ROLE: Partial<Record<Step, string>> = { office: 'admin_staff', principal: 'principal' };

export class MissingLadderHandler {
  private readonly logger = new Logger(MissingLadderHandler.name);

  constructor(
    private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getItem' | 'updateItem' | 'getClientForJob'>,
    private readonly messages: Pick<SystemMessagesService, 'send'>,
    private readonly now: () => Date = () => new Date(),
    private readonly staffRoles: StaffRolesRead = identityStaffRoles(ddb),
  ) {}

  async step(item: OutboxItem): Promise<'told' | 'skipped'> {
    const p = item.payload as Partial<MissingStepPayload>;
    if (!p.schoolId || !p.caseId || !p.step || !p.dueAt) {
      this.logger.error({ action: 'transport.missing.malformed', outboxKey: item.entityKey });
      return 'skipped';
    }
    if (Date.parse(p.dueAt) > this.now().getTime()) throw new Error(`due at ${p.dueAt}, not yet`);
    if (!(await academicFlagOn('acadTransportMissing', item.tenantId))) return 'skipped';
    const row = await this.row(item.tenantId, p.schoolId, p.caseId);
    if (!row || row.status !== 'open') return 'skipped';
    const { name, recipients } = await this.who(item.tenantId, row, p.step);
    if (!recipients.length) {
      this.logger.warn({ action: 'transport.missing.no_recipients', caseId: p.caseId, step: p.step });
      return 'skipped';
    }
    // Stamped first, so a close recorded meanwhile is refused and re-read, and its message is not lost.
    try {
      const at = this.now().toISOString();
      await this.ddb.updateItem(this.ddb.getSystemClient(), item.tenantId, MissingKeys.one(p.schoolId, p.caseId),
        `SET ${p.step}NotifiedAt = :at, updatedAt = :at`, { ':at': at, ':open': 'open' }, '#s = :open', { '#s': 'status' });
    } catch (error) {
      if ((error as Error).name === 'ConditionalCheckFailedException') return 'skipped';
      throw error;
    }
    const family = p.step === 'family';
    await this.send(item.tenantId, row.schoolId, MISSING_SOURCE, `${row.caseId}:${p.step}`, recipients,
      `${name} is not accounted for`,
      family ? `${name} was on the school bus and has not been accounted for since. Please call the school now.`
        : `${name} was on the school bus and has not been accounted for since. Check now and close the case when the child is found.`);
    return 'told';
  }

  /** To those who were alerted, and nobody else. */
  async closed(item: OutboxItem): Promise<'told' | 'skipped'> {
    const p = item.payload as Partial<MissingClosedPayload>;
    if (!p.schoolId || !p.caseId) return 'skipped';
    if (!(await academicFlagOn('acadTransportMissing', item.tenantId))) return 'skipped';
    const row = await this.row(item.tenantId, p.schoolId, p.caseId);
    if (!row || row.status !== 'closed') return 'skipped';
    const told = await Promise.all(STEPS.filter((s) => row[`${s}NotifiedAt`]).map((s) => this.who(item.tenantId, row, s)));
    const recipients = [...new Set(told.flatMap((t) => t.recipients))];
    if (!recipients.length) return 'skipped';
    const name = told[0].name;
    await this.send(item.tenantId, row.schoolId, MISSING_CLOSED_SOURCE, row.caseId, recipients, `${name} is safe`,
      row.outcome === 'raised_in_error' ? `${name} is accounted for. The earlier alert was raised in error.` : `${name} has been accounted for and is safe.`);
    return 'told';
  }

  private row(tenantId: string, schoolId: string, caseId: string): Promise<MissingCaseRow | null> {
    return this.ddb.getItem<MissingCaseRow>(this.ddb.getSystemClient(), tenantId, MissingKeys.one(schoolId, caseId));
  }

  private async who(tenantId: string, row: MissingCaseRow, step: Step): Promise<{ name: string; recipients: string[] }> {
    const student = await this.ddb.getItem<Student>(this.ddb.getSystemClient(), tenantId, EntityKeyBuilder.student(row.studentId));
    const role = STEP_ROLE[step];
    const staffIds = step === 'crew' ? row.crewStaffIds : role ? await this.holding(tenantId, row.schoolId, role) : [];
    const recipients = step === 'family'
      ? (student ? guardianRecipients(student, row.schoolId) : [])
      : staffIds.map((id) => `staff:${id}`);
    return { name: student?.firstName ?? 'A student', recipients };
  }

  private async holding(tenantId: string, schoolId: string, role: string): Promise<string[]> {
    return (await this.staffRoles(tenantId))
      .filter((s) => s.employmentStatus === 'active')
      .filter((s) => (s.schoolAssignments?.find((a) => a.schoolId === schoolId)?.role ?? (s.primarySchoolId === schoolId ? s.role : undefined)) === role)
      .map((s) => s.staffId);
  }

  private async send(tenantId: string, schoolId: string, source: string, dedupeKey: string, recipients: string[], title: string, body: string): Promise<void> {
    const sent = await this.messages.send({ tenantId }, {
      schoolId, source, dedupeKey, category: 'transport', recipients,
      title: title.slice(0, 120), body: body.slice(0, 1000),
      // A safety alert: the push is not held over quiet hours.
      timeCritical: true, channels: ['in_app', 'push'],
    });
    this.logger.log({ action: `${source}.sent`, dedupeKey, status: sent.status });
  }
}
