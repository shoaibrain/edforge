/**
 * #1664 / #1665 — whether a student-section association covers a date, for a
 * roll call taken on that date (a backdated roll must not use today's
 * roster).
 *
 * - It starts on `beginDate` (set by a move) or the day it was written.
 * - An active association has no end.
 * - An ended one covers its `endDate`, the last day in the classroom,
 *   inclusive. A move sets the old association's `endDate` and the new one's
 *   `beginDate` to the same day; that day belongs to the new classroom, so a
 *   moved association's `endDate` is exclusive.
 * - A legacy ended row with no `endDate` ends before the day it was dropped.
 */
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';

type Association = Pick<SectionEnrollment, 'enrolledAt' | 'beginDate' | 'endDate' | 'droppedAt' | 'dropReason'> & { isActive: unknown };

export function associationCoversDate(a: Association, date: string): boolean {
  const began = (a.beginDate ?? a.enrolledAt)?.slice(0, 10);
  if (began && date < began) return false;
  if (a.isActive === true || a.isActive === 'true') return true;
  if (a.endDate) return a.dropReason === 'moved' ? date < a.endDate : date <= a.endDate;
  const dropped = a.droppedAt?.slice(0, 10);
  return !!dropped && date < dropped;
}
