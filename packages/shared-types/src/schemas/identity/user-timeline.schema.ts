/**
 * Access timeline — Platform Core S10 (CORE-10.B00, DATA-01).
 *
 * `GET /users/:id/timeline` (CORE-10.B01) merges what happened to one
 * person's access, newest first: the people audit rows about them, the
 * invitations sent to them, their sign-ins and their revoked sessions.
 */

import { z } from 'zod';
import { isoDateSchema } from '../common';
import { peopleAuditEventSchema } from './people-audit.schema';
import { userInvitationSchema } from './user-account.schema';

export const userTimelineSourceSchema = z.enum(['audit', 'invitation', 'sign_in', 'sessions_revoked']);
export type UserTimelineSource = z.infer<typeof userTimelineSourceSchema>;

const entryBase = {
  /** Stable and unique within the timeline. */
  entryId: z.string(),
  occurredAt: isoDateSchema,
};

export const userTimelineEntrySchema = z.discriminatedUnion('kind', [
  z.object({
    ...entryBase,
    kind: z.literal('audit'),
    event: peopleAuditEventSchema,
    /** The acting person's name; absent for system changes or an actor who no longer exists. */
    actorName: z.string().optional(),
  }),
  z.object({
    ...entryBase,
    kind: z.literal('invitation'),
    invitation: userInvitationSchema,
    sentByName: z.string().optional(),
  }),
  z.object({
    ...entryBase,
    kind: z.literal('sign_in'),
    outcome: z.enum(['success', 'failed', 'blocked']),
    deviceType: z.string().optional(),
    browser: z.string().optional(),
    os: z.string().optional(),
    failureReason: z.string().optional(),
  }),
  z.object({
    ...entryBase,
    kind: z.literal('sessions_revoked'),
    /** Sessions ended together by one action. */
    count: z.number().int().min(1),
    reason: z.string().optional(),
  }),
]);
export type UserTimelineEntryDto = z.infer<typeof userTimelineEntrySchema>;

export const userTimelineQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
});
export type UserTimelineQueryDto = z.infer<typeof userTimelineQuerySchema>;

export const userTimelinePageSchema = z.object({
  items: z.array(userTimelineEntrySchema),
  lastEvaluatedKey: z.string().optional(),
  /** A page can hold fewer than `limit` entries while this is true: follow the cursor. */
  hasMore: z.boolean(),
  /** Sources that could not be read in full for this page; entries from them may be missing. */
  incomplete: z.array(userTimelineSourceSchema).optional(),
});
export type UserTimelinePageDto = z.infer<typeof userTimelinePageSchema>;
