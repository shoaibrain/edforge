import { userTimelineEntrySchema, userTimelinePageSchema, userTimelineQuerySchema } from './user-timeline.schema';

const at = '2026-11-17T08:00:00.000Z';

describe('user timeline (CORE-10.B00)', () => {
  it('accepts one entry of each kind', () => {
    const entries = [
      {
        entryId: 'AUDIT#PEOPLE#x', occurredAt: at, kind: 'audit', actorName: 'Asha Rai',
        event: { auditId: 'a1', occurredAt: at, action: 'ROLE_ASSIGNED', actor: { userId: 'u0', kind: 'user' }, target: { type: 'ROLE_ASSIGNMENT', id: 'USER#u1#ROLE#s1' }, subject: { userId: 'u1', schoolId: 's1' } },
      },
      {
        entryId: 'USER#u1#INVITE#x', occurredAt: at, kind: 'invitation',
        invitation: { invitationId: 'i1', userId: 'u1', kind: 'created', sentAt: at, sentBy: 'u0', expiresAt: '2026-11-24T08:00:00.000Z' },
      },
      { entryId: 'USER#u1#LOGIN#x', occurredAt: at, kind: 'sign_in', outcome: 'success', deviceType: 'desktop' },
      { entryId: 'SESSIONS#x', occurredAt: at, kind: 'sessions_revoked', count: 2, reason: 'user_suspended' },
    ];
    for (const entry of entries) expect(userTimelineEntrySchema.parse(entry)).toEqual(entry);
  });

  it('refuses an unknown kind and a zero-session revocation', () => {
    expect(userTimelineEntrySchema.safeParse({ entryId: 'x', occurredAt: at, kind: 'other' }).success).toBe(false);
    expect(userTimelineEntrySchema.safeParse({ entryId: 'x', occurredAt: at, kind: 'sessions_revoked', count: 0 }).success).toBe(false);
  });

  it('a page may flag sources it could not read in full', () => {
    expect(userTimelinePageSchema.parse({ items: [], hasMore: true, lastEvaluatedKey: 'c', incomplete: ['sessions_revoked'] }).incomplete).toEqual(['sessions_revoked']);
  });

  it('the query takes a limit of 1–100 and a cursor', () => {
    expect(userTimelineQuerySchema.parse({ limit: '25', cursor: 'c' })).toEqual({ limit: 25, cursor: 'c' });
    expect(userTimelineQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
  });
});
