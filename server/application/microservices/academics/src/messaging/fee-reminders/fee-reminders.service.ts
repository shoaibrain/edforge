import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { formatCurrency } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { DataScopeService } from '../../common/services/data-scope.service';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import type { Student } from '../../common/entities/student.entity';
import type { RequestContext } from '../../common/entities';
import { isPartyKey } from '../delivery/message-delivery';
import { SystemMessageError, SystemMessagesService, type SystemSendResult } from '../system/system-messages.service';

/** A reminder is a money job: the vice principal never acts on money (RULES 9). */
export const FEE_REMINDER_SENDERS: ReadonlySet<string> = new Set(['TenantAdmin', 'Principal', 'Accountant']);
export const FEE_REMINDER_SOURCE = 'finance.fee_reminder';
export const FEE_REMINDER_PUSH_TITLE = 'Message from school';
export const FEE_REMINDER_PUSH_BODY = 'You have a new message about fees.';

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const feeReminderDeliverySchema = z.object({
  schoolId: z.string().uuid(),
  studentId: z.string().uuid(),
  dedupeKey: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  totalPaisa: z.number().int().positive().max(100_000_000_000),
  bills: z.array(z.object({
    invoiceNumber: z.string().min(1).max(40).regex(/^[A-Za-z0-9._/#-]+$/),
    amountDuePaisa: z.number().int().positive().max(100_000_000_000),
    dueDate: isoDay.optional(),
  }).strict()).min(1).max(10),
}).strict();
export type FeeReminderDeliveryDto = z.infer<typeof feeReminderDeliverySchema>;

export interface FeeReminderReach { inApp: number; push: number; whatsapp: number }
export type FeeReminderDeliveryAnswer =
  | { status: 'queued' | 'duplicate'; reach: FeeReminderReach }
  | { status: 'disabled' | 'no_family' };

const money = (paisa: number, currency?: string) => (currency ? formatCurrency(paisa / 100, currency) : (paisa / 100).toFixed(2));

/** The in-app words. Finance sends figures, never text, so this is the only wording a family sees. */
export function feeReminderText(studentName: string, dto: Pick<FeeReminderDeliveryDto, 'bills' | 'totalPaisa' | 'currency'>): string {
  const bills = dto.bills.map((b) => `${b.invoiceNumber}: ${money(b.amountDuePaisa, dto.currency)}${b.dueDate ? `, due ${b.dueDate}` : ''}`);
  return [`Fee reminder for ${studentName}.`, `Open bills: ${bills.join('; ')}.`, `Total due: ${money(dto.totalPaisa, dto.currency)}.`].join('\n');
}

/**
 * #2359 — delivers a fee reminder that finance has checked and will record.
 * Each guardian with a login gets an in-app message naming the bills and a
 * separate web push that says only that a message about fees is waiting (a
 * push shows on a lock screen, so it carries no figures). A family with no
 * guardian login goes on the school's WhatsApp tap queue instead. No SMS.
 *
 * Every send is keyed on finance's note id, so a repeat sends nothing new.
 */
@Injectable()
export class FeeReminderDeliveryService {
  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly messages: SystemMessagesService,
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
    const guardians = student.guardians ?? [];
    if (guardians.length === 0) return { status: 'no_family' };

    const withLogin = [...new Set(guardians.filter((g) => g.userId && !g.contactRestricted).map((g) => `guardian:${g.userId}`))].filter(isPartyKey);
    const studentName = `${student.firstName ?? ''} ${student.lastName ?? ''}`.trim();
    const body = feeReminderText(studentName, dto);
    const base = { schoolId: dto.schoolId, source: FEE_REMINDER_SOURCE, category: 'billing' as const };
    const ctx = { tenantId: context.tenantId };

    try {
      if (withLogin.length > 0) {
        const inbox = await this.messages.send(ctx, { ...base, dedupeKey: `${dto.dedupeKey}:inbox`, recipients: withLogin, title: 'Fee reminder', body, channels: ['in_app'] });
        if (inbox.status === 'disabled') return { status: 'disabled' };
        const push = await this.messages.send(ctx, { ...base, dedupeKey: `${dto.dedupeKey}:push`, recipients: withLogin, title: FEE_REMINDER_PUSH_TITLE, body: FEE_REMINDER_PUSH_BODY, channels: ['push'] });
        return { status: answer(inbox, push), reach: { inApp: withLogin.length, push: withLogin.length, whatsapp: 0 } };
      }
      const tap = await this.messages.send(ctx, { ...base, dedupeKey: `${dto.dedupeKey}:whatsapp`, recipients: [`family:${dto.studentId}`], title: 'Fee reminder', body, channels: ['whatsapp'] });
      if (tap.status === 'disabled') return { status: 'disabled' };
      return { status: answer(tap), reach: { inApp: 0, push: 0, whatsapp: 1 } };
    } catch (err) {
      if (err instanceof SystemMessageError) throw new BadRequestException({ code: err.code, message: err.message });
      throw err;
    }
  }
}

const answer = (...sends: SystemSendResult[]): 'queued' | 'duplicate' => (sends.every((s) => s.status === 'duplicate') ? 'duplicate' : 'queued');
