import { daysBetween, schoolDayOfStored } from '../common/utils/school-days';
import type { AccountFacts } from './account-report';
import { REMINDER_QUIET_DAYS } from './follow-up';
import type { StudentCollection } from '../collection-notes/promise-state';
import type { InstalmentPlanView, ReminderSuggestion } from '@aibrains/shared-types';

export const REMINDER_LEAD_DAYS = 3;

/**
 * Which reminder to offer the accountant for an account, if any. The server names the
 * situation and the figures; the screen words it in the school's language. A person
 * sends it (WhatsApp tap or in-app) and the notice is then written as a collection
 * note: nothing is sent from here.
 */

export function reminderOf(
  f: AccountFacts,
  today: string,
  collection?: StudentCollection,
  plan?: InstalmentPlanView,
  timeZone?: string | null,
): ReminderSuggestion | undefined {
  if (!(f.balance > 0)) return undefined;
  if (collection?.lastNotice) {
    const since = daysBetween(schoolDayOfStored(collection.lastNotice.sentAt, timeZone), today);
    if (since >= 0 && since < REMINDER_QUIET_DAYS) return undefined;
  }
  const live = plan && (plan.state === 'active' || plan.state === 'broken') ? plan : undefined;
  const late = live?.instalments.find((i) => i.state === 'late');
  if (late) return { kind: 'INSTALMENT_LATE', amount: Math.min(f.balance, late.owed ?? late.amount), dueDate: late.dueDate };
  const promise = collection?.promise;
  if (promise?.state === 'broken') return { kind: 'PROMISE_BROKEN', amount: Math.min(f.balance, promise.amount), dueDate: promise.promisedDate };
  const next = live?.instalments.find((i) => i.state === 'due' || (i.state === 'upcoming' && daysBetween(today, i.dueDate) <= REMINDER_LEAD_DAYS));
  if (next) return { kind: 'INSTALMENT_DUE', amount: Math.min(f.balance, next.owed ?? next.amount), dueDate: next.dueDate };
  if (f.overdue > 0 && !live) return { kind: 'OVERDUE', amount: Math.min(f.balance, f.overdue) };
  return undefined;
}
