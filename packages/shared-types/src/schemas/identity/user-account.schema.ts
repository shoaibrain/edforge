/**
 * Accounts, invitations and the users list (Platform Core S8, CORE-8.B00;
 * LC-09, LC-10, UX-07, UX-09).
 */

import { z } from 'zod';
import { createPaginatedResponseSchema, emailSchema, isoDateSchema } from '../common';
import { abacSchoolRoleSchema } from './role.schema';
import { accountStatusSchema, globalRoleSchema, userResponseSchema, userStatusSchema } from './user.schema';

// ============================================
// Users list (CORE-8.B09)
// ============================================

/** A user's live roles at one school. */
export const userSchoolRolesSchema = z.object({
  schoolId: z.string(),
  roles: z.array(abacSchoolRoleSchema),
});
export type UserSchoolRolesDto = z.infer<typeof userSchoolRolesSchema>;

export const userListItemSchema = userResponseSchema.extend({
  schoolRoles: z.array(userSchoolRolesSchema),
  accountStatus: accountStatusSchema,
});
export type UserListItemDto = z.infer<typeof userListItemSchema>;

export const userListPageSchema = createPaginatedResponseSchema(userListItemSchema);
export type UserListPageDto = z.infer<typeof userListPageSchema>;

/**
 * `GET /users/summary` (#1551): every user `GET /users` lists, counted by the
 * account status its `accountStatus` filter matches. `total` is their sum.
 */
export const userSummarySchema = z.object({
  total: z.number().int().min(0),
  invited: z.number().int().min(0),
  expired: z.number().int().min(0),
  active: z.number().int().min(0),
  disabled: z.number().int().min(0),
});
export type UserSummaryDto = z.infer<typeof userSummarySchema>;

/** `GET /users` query: every filter is applied on the server; `cursor` is the last page's `lastEvaluatedKey`. */
export const userListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
  search: z.string().max(100).optional(),
  status: userStatusSchema.optional(),
  accountStatus: accountStatusSchema.optional(),
  globalRole: globalRoleSchema.optional(),
  schoolId: z.string().optional(),
  role: abacSchoolRoleSchema.optional(),
});
export type UserListQueryDto = z.infer<typeof userListQuerySchema>;

// ============================================
// Invitations (CORE-8.B03, CORE-8.B04)
// ============================================

/**
 * How an invitation went out: with the account, resent as is, re-issued with
 * a new temporary password, or sent to the new address of a login whose email
 * was changed.
 */
export const invitationKindSchema = z.enum(['created', 'resent', 'reissued', 'email_changed']);
export type InvitationKind = z.infer<typeof invitationKindSchema>;

export const userInvitationSchema = z.object({
  invitationId: z.string(),
  userId: z.string(),
  kind: invitationKindSchema,
  sentAt: isoDateSchema,
  sentBy: z.string(),
  /** When the temporary password it carries stops working. */
  expiresAt: isoDateSchema,
});
export type UserInvitationDto = z.infer<typeof userInvitationSchema>;

export const userInvitationListSchema = z.object({
  items: z.array(userInvitationSchema),
});
export type UserInvitationListDto = z.infer<typeof userInvitationListSchema>;

/** `POST /users/:id/invitations` takes no fields: the server resends, or re-issues when the invitation has expired. */
export const sendInvitationSchema = z.object({}).strict();
export type SendInvitationDto = z.infer<typeof sendInvitationSchema>;

export const sendInvitationResultSchema = z.object({
  userId: z.string(),
  invitation: userInvitationSchema,
  accountStatus: accountStatusSchema,
});
export type SendInvitationResultDto = z.infer<typeof sendInvitationResultSchema>;

// ============================================
// Login email
// ============================================

/**
 * `PATCH /staff/:staffId/account` with `action: 'change_email'` — move a staff
 * login that has never been used to a new sign-in email (a placeholder from an
 * import, a typo). The login is issued again under the new address, which gets
 * the invitation; the response names the user id it has now. Send an
 * `Idempotency-Key`; a retry after a lost response gets the same result.
 */
export const changeLoginEmailSchema = z.object({
  action: z.literal('change_email'),
  email: emailSchema,
  reason: z.string().trim().min(1).max(500),
}).strict();
export type ChangeLoginEmailDto = z.infer<typeof changeLoginEmailSchema>;

/** Why a login email change is refused (409 `LOGIN_EMAIL_CHANGE_NOT_AVAILABLE`, field `reason`). */
export const loginEmailChangeRefusalSchema = z.enum([
  'self',
  'admin_target',
  'signed_in',
  'disabled',
  'portal_link',
  'other_records',
  'other_staff',
  'login_missing',
]);
export type LoginEmailChangeRefusal = z.infer<typeof loginEmailChangeRefusalSchema>;

export const loginEmailChangeResultSchema = z.object({
  userId: z.string(),
  previousUserId: z.string(),
  email: z.string(),
  accountStatus: accountStatusSchema,
  invitation: userInvitationSchema,
});
export type LoginEmailChangeResultDto = z.infer<typeof loginEmailChangeResultSchema>;
