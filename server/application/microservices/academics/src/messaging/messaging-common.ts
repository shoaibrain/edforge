import { ConflictException } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { academicFlagOn } from '@app/common-utils';
import { getArchetypeDefaults, gregorianToBs, type MessageCountsDto, type MessageRecipientStatus } from '@aibrains/shared-types';

export type MessagingFlag = 'acadStaffMessages' | 'acadAbsenceTexts';

/** One send row, its audit row, and the rest of a transaction's 100 items. */
export const MAX_TRANSACT_ITEMS = 100;

export async function messagingOn(key: MessagingFlag, tenantId: string): Promise<boolean> {
  return academicFlagOn(key, tenantId);
}

export async function requireMessaging(key: MessagingFlag, tenantId: string, code: string, what: string): Promise<void> {
  if (!(await messagingOn(key, tenantId))) {
    throw new ConflictException({ code, message: `${what} is not turned on for this tenant`, meta: { flag: key } });
  }
}

/** A retry naming the same request lands on the same send, so it cannot go out twice. */
export function sendIdFor(tenantId: string, schoolId: string, kind: string, requestId?: string): string {
  if (!requestId) return randomUUID();
  const h = createHash('sha256').update(`${tenantId}\u0000${schoolId}\u0000${kind}\u0000${requestId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function countOutcomes(recipients: ReadonlyArray<{ status: MessageRecipientStatus }>): MessageCountsDto {
  return {
    delivered: recipients.filter((r) => r.status === 'delivered').length,
    suppressed: recipients.filter((r) => r.status === 'suppressed').length,
    notSent: recipients.filter((r) => r.status === 'not_sent').length,
  };
}

export function conditionFailedAt(error: unknown, index: number): boolean {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> } | null;
  return e?.name === 'TransactionCanceledException' && e.CancellationReasons?.[index]?.Code === 'ConditionalCheckFailed';
}

/** Formats YYYY-MM-DD in Bikram Sambat when the tenant's archetype uses BS; falls back to ISO otherwise. */
export function formatAbsenceDate(date: string, archetype?: string | null): string {
  if (!archetype) return date;
  try {
    if (getArchetypeDefaults(archetype as never).calendarSystem !== 'bikram_sambat') return date;
    const bs = gregorianToBs(date);
    return `${bs.year}-${String(bs.month).padStart(2, '0')}-${String(bs.day).padStart(2, '0')}`;
  } catch {
    return date;
  }
}

/** The text one guardian would receive: the template with this student's first name and the day. */
export function renderAbsenceText(body: string, student: { firstName?: string }, date: string): string {
  return body.replace(/\{studentFirstName\}/g, student.firstName ?? '').replace(/\{date\}/g, date);
}
