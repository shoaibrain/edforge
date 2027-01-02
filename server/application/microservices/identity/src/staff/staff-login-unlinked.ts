/**
 * The identity outbox kind for a login taken off a staff record: its staff
 * access has to end. It rides the switch's own transaction, so a failure is
 * retried instead of leaving the old login with school access.
 */
export const STAFF_LOGIN_UNLINKED = 'STAFF_LOGIN_UNLINKED';

export interface StaffLoginUnlinkedPayload extends Record<string, unknown> {
  userId: string;
  actorUserId: string;
}
