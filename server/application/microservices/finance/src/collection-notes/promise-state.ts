import type { CollectionNote, PromiseState } from '@aibrains/shared-types';
import { addMoney } from '../common/utils/money';
import type { CollectionNoteEntity, FeeReminderRecord } from '../common/entities/collection-note.entity';

export interface StudentCollection {
  /** The promise now in force, if the latest one is not cancelled or replaced. */
  promise?: { id: string; amount: number; promisedDate: string; state: PromiseState };
  lastNotice?: { sentAt: string; channel: string };
  states: Map<string, PromiseState>;
}

/**
 * One student's notes (any order) to the state of every promise. Kept when the
 * payments made since the promise reach its amount, whenever they were made;
 * broken when the promised day has passed and they do not; otherwise pending.
 * A later promise supersedes an earlier one; a cancel ends the one it names.
 */
export function collectionOf(notes: readonly CollectionNoteEntity[], totalPaid: number, today: string): StudentCollection {
  const sorted = [...notes].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const cancelled = new Set(sorted.filter((n) => n.kind === 'promise_cancelled' && n.promiseId).map((n) => n.promiseId!));
  const promises = sorted.filter((n) => n.kind === 'promise');
  const states = new Map<string, PromiseState>();
  promises.forEach((p, i) => {
    const paidSince = addMoney(totalPaid, -(p.totalPaidAtPromise ?? 0));
    const state: PromiseState = cancelled.has(p.noteId)
      ? 'cancelled'
      : i < promises.length - 1 ? 'superseded'
      : paidSince >= (p.amount ?? 0) ? 'kept'
      : (p.promisedDate ?? '') < today ? 'broken' : 'pending';
    states.set(p.noteId, state);
  });
  const latest = promises[promises.length - 1];
  const notices = sorted.filter((n) => n.kind === 'notice');
  const lastNotice = notices[notices.length - 1];
  return {
    states,
    ...(latest && states.get(latest.noteId) !== 'cancelled'
      ? { promise: { id: latest.noteId, amount: latest.amount ?? 0, promisedDate: latest.promisedDate ?? '', state: states.get(latest.noteId)! } }
      : {}),
    ...(lastNotice ? { lastNotice: { sentAt: lastNotice.createdAt, channel: lastNotice.channel ?? 'other' } } : {}),
  };
}

export type CollectionNoteDto = CollectionNote & { reminder?: Pick<FeeReminderRecord, 'totalPaisa' | 'bills' | 'delivery' | 'reach'> };

export function noteToDto(e: CollectionNoteEntity, state?: PromiseState): CollectionNoteDto {
  return {
    id: e.noteId,
    kind: e.kind,
    schoolId: e.schoolId,
    studentId: e.studentId,
    ...(e.channel ? { channel: e.channel } : {}),
    ...(e.text ? { text: e.text } : {}),
    ...(e.amount !== undefined ? { amount: e.amount } : {}),
    ...(e.promisedDate ? { promisedDate: e.promisedDate } : {}),
    ...(e.promiseId ? { promiseId: e.promiseId } : {}),
    ...(state ? { promiseState: state } : {}),
    ...(e.reminder ? { reminder: { totalPaisa: e.reminder.totalPaisa, bills: e.reminder.bills, delivery: e.reminder.delivery, ...(e.reminder.reach ? { reach: e.reminder.reach } : {}) } } : {}),
    createdAt: e.createdAt,
    createdBy: e.createdBy,
  };
}
