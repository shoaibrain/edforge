import { accountStatusSchema, userResponseSchema } from './user.schema';
import {
  sendInvitationResultSchema,
  sendInvitationSchema,
  userInvitationListSchema,
  userListItemSchema,
  userListQuerySchema,
  userSummarySchema,
} from './user-account.schema';

const NOW = '2026-11-17T10:00:00.000Z';
const user = {
  userId: 'u-1', email: 'asha@example.test', firstName: 'Asha', lastName: 'Rai', globalRole: 'TenantUser', status: 'pending',
  createdAt: NOW, updatedAt: NOW,
};
const invitation = { invitationId: 'i-1', userId: 'u-1', kind: 'resent', sentAt: NOW, sentBy: 'admin-1', expiresAt: '2026-11-24T10:00:00.000Z' };

describe('account and invitation schemas (CORE-8.B00)', () => {
  it('account status is one of four values, optional on the user response with lastInvitedAt', () => {
    expect(accountStatusSchema.options).toEqual(['invited', 'expired', 'active', 'disabled']);
    expect(userResponseSchema.parse({ ...user, accountStatus: 'invited', lastInvitedAt: NOW })).toMatchObject({ accountStatus: 'invited', lastInvitedAt: NOW });
    expect(userResponseSchema.safeParse(user).success).toBe(true);
  });

  it('a users list item carries school roles and a required account status', () => {
    const item = { ...user, accountStatus: 'active', schoolRoles: [{ schoolId: 's-1', roles: ['Teacher', 'Parent'] }] };
    expect(userListItemSchema.parse(item)).toEqual(item);
    expect(userListItemSchema.safeParse({ ...item, accountStatus: undefined }).success).toBe(false);
    expect(userListItemSchema.safeParse({ ...item, schoolRoles: [{ schoolId: 's-1', roles: ['Janitor'] }] }).success).toBe(false);
  });

  it('the users summary carries a count per account status and the total (#1551)', () => {
    const summary = { total: 612, invited: 40, expired: 12, active: 548, disabled: 12 };
    expect(userSummarySchema.parse(summary)).toEqual(summary);
    expect(Object.keys(userSummarySchema.shape).filter((k) => k !== 'total')).toEqual(accountStatusSchema.options);
    expect(userSummarySchema.safeParse({ ...summary, expired: undefined }).success).toBe(false);
    expect(userSummarySchema.safeParse({ ...summary, active: -1 }).success).toBe(false);
  });

  it('the list query coerces the limit and validates each filter', () => {
    expect(userListQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(userListQuerySchema.parse({ limit: '20', accountStatus: 'expired', globalRole: 'TenantUser', role: 'Parent' }))
      .toEqual({ limit: 20, accountStatus: 'expired', globalRole: 'TenantUser', role: 'Parent' });
    expect(userListQuerySchema.safeParse({ globalRole: 'StandardUser' }).success).toBe(false);
    expect(userListQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
  });

  it('invitation rows and the send result', () => {
    expect(userInvitationListSchema.parse({ items: [invitation] })).toEqual({ items: [invitation] });
    expect(userInvitationListSchema.safeParse({ items: [{ ...invitation, kind: 'emailed' }] }).success).toBe(false);
    expect(sendInvitationResultSchema.parse({ userId: 'u-1', invitation, accountStatus: 'invited' })).toMatchObject({ accountStatus: 'invited' });
  });

  it('sending an invitation takes no fields (no admin-chosen password)', () => {
    expect(sendInvitationSchema.parse({})).toEqual({});
    expect(sendInvitationSchema.safeParse({ temporaryPassword: 'Temp-pass-1' }).success).toBe(false);
  });
});
