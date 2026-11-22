import type { Enrollment } from '../common/entities/enrollment.entity';
import { getAllowedTransitions } from '../common/utils/enrollment-state-machine';
import { YEAR_END_EXIT_TYPE } from '../enrollment/exit-association';

/**
 * Why no promotion decision applies to the association as read, or undefined
 * while it has not ended. An association is exited at most once and the
 * year's outcome is decided before it ends, so the order is promote, then
 * close: a row the year-end close graduated is refused like any other ended
 * one. A row with no status predates stored statuses and has not ended.
 */
export function promotionRefusal(read: Pick<Enrollment, 'status' | 'exitWithdrawTypeDescriptor'>): string | undefined {
  if (!read.status || getAllowedTransitions(read.status).length > 0) return undefined;
  return read.exitWithdrawTypeDescriptor?.trim() === YEAR_END_EXIT_TYPE
    ? `the enrollment has already ended (${read.status}); promote before closing the year`
    : `the enrollment has already ended (${read.status}); a promotion decision needs an enrollment that has not ended`;
}
