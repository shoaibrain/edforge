import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { formatCurrency } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { DataScopeService } from '../../common/services/data-scope.service';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import type { Student } from '../../common/entities/student.entity';
import type { RequestContext } from '../../common/entities';
import { isPartyKey } from '../delivery/message-delivery';
import { academicFlagOn } from '@app/common-utils';
import { SystemMessageError, SystemMessagesService, systemSendId, type SystemSendResult } from '../system/system-messages.service';
import { loadContactBlock } from '../contact-block';
import { familyGuardian, whatsappReach, type WhatsappDoneEntity } from '../whatsapp/whatsapp-queue.service';
import { FinanceFeeReminderReader, type FinanceFeeReminder } from './finance-fee-reminder-reader';
import { readingGuardians } from '../../common/record-access';

/** A reminder is a money job: the vice principal never acts on money (RULES 9). */
export const FEE_REMINDER_SENDERS: ReadonlySet<string> = new Set(['TenantAdmin', 'Principal', 'Accountant']);
export const FEE_REMINDER_SOURCE = 'finance.fee_reminder';
export const FEE_REMINDER_PUSH_TITLE = 'Message from school';
export const FEE_REMINDER_PUSH_BODY = 'You have a new message about fees.';

/** Ids only. Every amount, bill number and due date in the message is read from finance's record. */
export const feeReminderDeliverySchema = z.object({
  schoolId: z.string().uuid(),
  studentId: z.string().uuid(),
  noteId: z.string().uuid(),
}).strict();
export type FeeReminderDeliveryDto = z.infer<typeof feeReminderDeliverySchema>;

export interface FeeReminderReach { inApp: number; push: number; whatsapp: number }
export type FeeReminderDeliveryAnswer =
  | { status: 'queued' | 'duplicate'; reach: FeeReminderReach }
  | { status: 'disabled' | 'no_family' }
  | { status: 'waiting' }
  | { status: 'reached'; at: string }
  | { status: 'not_reachable'; reason: string };

const money = (paisa: number, currency?: string) => (currency ? formatCurrency(paisa / 100, currency) : (paisa / 100).toFixed(2));

/** The in-app words, from finance's recorded figures. This is the only wording a family sees. */
export function feeReminderText(studentName: string, dto: Pick<FinanceFeeReminder, 'bills' | 'totalPaisa' | 'currency'> & { billCount?: number }): string {
  const bills = dto.bills.map((b) => `${b.invoiceNumber}: ${money(b.amountDuePaisa, dto.currency)}${b.dueDate ? `, due ${b.dueDate}` : ''}`);
  const more = (dto.billCount ?? dto.bills.length) - dto.bills.length;
  if (more > 0) bills.push(`${more} more`);
  return [`Fee reminder for ${studentName}.`, `Open bills: ${bills.join('; ')}.`, `Total due: ${money(dto.totalPaisa, dto.currency)}.`].join('\n');
}

/**
 * #2359 — delivers a fee reminder that finance has checked and will record.
 * Each guardian with a login gets an in-app message naming the bills and a
 * separate web push that says only that a message about fees is waiting (a
 * push shows on a lock screen, so it carries no figures). A family with no
 * guardian login goes on the school's WhatsApp tap queue instead, if the
 * queue can reach it (phone, consent); if not, nothing is queued and the
 * answer says why. Asked again about a queued reminder, it answers whether
 * the office has opened it. No SMS.
 *
 * The request names ids only; the bills, amounts and due dates are read from
 * finance's recorded reminder under the caller's token. Every send is keyed
 * on finance's note id, so a repeat sends nothing new.
 */
@Injectable()
export class FeeReminderDeliveryService {
  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly messages: SystemMessagesService,
    private readonly finance: FinanceFeeReminderReader,
  ) {}

  async deliver(dto: FeeReminderDeliveryDto, context: RequestContext): Promise<FeeReminderDeliveryAnswer> {
    const scope = await this.dataScope.resolveScope(context.userId, dto.schoolId, context);
    if (!FEE_REMINDER_SENDERS.has(scope.role ?? '')) {
      throw new ForbiddenException({ code: 'FEE_REMINDER_NOT_ALLOWED', message: 'Only the principal, an accountant or an admin can send a fee reminder' });
    }
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const student = await this.ddb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(dto.studentId));
    if (!student || student.primarySchoolId !== dto.schoolId) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student at this school' });
    }
    const standing = await this.listed(client, dto, context);
    if (standing) return standing;
    const reminder = await this.finance.reminder(dto.schoolId, dto.noteId, context);
    if (!reminder || reminder.noteId !== dto.noteId || reminder.studentId !== dto.studentId) {
      throw new NotFoundException({ code: 'FEE_REMINDER_NOT_FOUND', message: 'No fee reminder waiting to be sent for this student' });
    }
    const guardians = readingGuardians(student);
    if (guardians.length === 0) return { status: 'no_family' };

    const block = await loadContactBlock(this.ddb, context.tenantId);
    const withLogin = [...new Set(guardians.filter((g) => g.userId && !g.contactRestricted && !block.login(g.userId)).map((g) => `guardian:${g.userId}`))].filter(isPartyKey);
    const studentName = `${student.firstName ?? ''} ${student.lastName ?? ''}`.trim();
    const body = feeReminderText(studentName, reminder);
    const base = { schoolId: dto.schoolId, source: FEE_REMINDER_SOURCE, category: 'billing' as const, studentId: dto.studentId };
    const ctx = { tenantId: context.tenantId };

    try {
      if (withLogin.length > 0) {
        const inbox = await this.messages.send(ctx, { ...base, dedupeKey: `${dto.noteId}:inbox`, recipients: withLogin, title: 'Fee reminder', body, channels: ['in_app'] });
        if (inbox.status === 'disabled') return { status: 'disabled' };
        const push = await this.messages.send(ctx, { ...base, dedupeKey: `${dto.noteId}:push`, recipients: withLogin, title: FEE_REMINDER_PUSH_TITLE, body: FEE_REMINDER_PUSH_BODY, channels: ['push'] });
        return { status: answer(inbox, push), reach: { inApp: withLogin.length, push: withLogin.length, whatsapp: 0 } };
      }
      if (!(await academicFlagOn('acadWhatsappQueue', context.tenantId))) return { status: 'not_reachable', reason: 'whatsapp_off' };
      const { blocked } = await whatsappReach(this.ddb, client, context.tenantId, dto.studentId, familyGuardian(student, block)!, block);
      if (blocked) return { status: 'not_reachable', reason: blocked };
      const tap = await this.messages.send(ctx, { ...base, dedupeKey: `${dto.noteId}:whatsapp`, recipients: [`family:${dto.studentId}`], title: 'Fee reminder', body, channels: ['whatsapp'] });
      if (tap.status === 'disabled') return { status: 'disabled' };
      return { status: answer(tap), reach: { inApp: 0, push: 0, whatsapp: 1 } };
    } catch (err) {
      if (err instanceof SystemMessageError) throw new BadRequestException({ code: err.code, message: err.message });
      throw err;
    }
  }

  /** Where the WhatsApp entry of this note stands; undefined when the note was never listed. */
  private async listed(client: Awaited<ReturnType<DynamoDBClientService['getClient']>>, dto: FeeReminderDeliveryDto, context: RequestContext): Promise<FeeReminderDeliveryAnswer | undefined> {
    const { tenantId } = context;
    const sendId = systemSendId(tenantId, dto.schoolId, FEE_REMINDER_SOURCE, `${dto.noteId}:whatsapp`);
    if (!(await this.ddb.getItem(client, tenantId, EntityKeyBuilder.systemMessage(dto.schoolId, sendId)))) return undefined;
    const done = await this.ddb.getItem<WhatsappDoneEntity>(client, tenantId, EntityKeyBuilder.waDone(dto.schoolId, sendId, `family:${dto.studentId}`));
    if (!done) return { status: 'waiting' };
    return done.status === 'opened' ? { status: 'reached', at: done.at } : { status: 'not_reachable', reason: 'skipped' };
  }
}

const answer = (...sends: SystemSendResult[]): 'queued' | 'duplicate' => (sends.every((s) => s.status === 'duplicate') ? 'duplicate' : 'queued');
