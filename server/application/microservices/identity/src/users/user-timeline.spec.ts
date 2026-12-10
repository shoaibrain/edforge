/**
 * CORE-10.B01 (DATA-01) — `GET /users/:id/timeline` merges people audit rows,
 * invitations, sign-ins and revoked sessions for one person, newest first,
 * with a cursor that neither skips nor repeats an entry.
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable } from '../../../../test/access-harness';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { UserTimeline } from './user-timeline';

const T = 'tenant-1';
const U = 'u1';
type Row = Record<string, unknown> & { entityKey: string };

/** Enough of DynamoDBClientService for the timeline: key ranges, prefixes and batch gets, with pages. */
class MemoryTable {
  rows: Row[] = [];
  reads = 0;

  put(...rows: Row[]) {
    this.rows.push(...rows);
  }

  async queryKeyRange(_c: unknown, tenantId: string, from: string, to: string, opts: { limit?: number; startKey?: { entityKey: string }; descending?: boolean }) {
    this.reads++;
    let range = this.rows.filter((r) => r.tenantId === tenantId && r.entityKey >= from && r.entityKey <= to)
      .sort((a, b) => (a.entityKey < b.entityKey ? -1 : 1));
    if (opts.descending) range = range.reverse();
    if (opts.startKey) {
      const start = opts.startKey.entityKey;
      range = range.filter((r) => (opts.descending ? r.entityKey < start : r.entityKey > start));
    }
    const examined = range.slice(0, opts.limit ?? range.length);
    const more = examined.length < range.length;
    return { items: examined, lastEvaluatedKey: more ? { tenantId, entityKey: examined[examined.length - 1].entityKey } : undefined };
  }

  async query(_c: unknown, tenantId: string, prefix: string, _f: string, values: Record<string, unknown>, _n: unknown, limit: number, startKey?: { entityKey: string }) {
    let range = this.rows.filter((r) => r.tenantId === tenantId && r.entityKey.startsWith(prefix)).sort((a, b) => (a.entityKey < b.entityKey ? -1 : 1));
    if (startKey) range = range.filter((r) => r.entityKey > startKey.entityKey);
    const examined = range.slice(0, limit);
    const more = examined.length < range.length;
    return {
      items: examined.filter((r) => r.userId === values[':userId'] && r.status === values[':revoked']),
      lastEvaluatedKey: more ? Buffer.from(JSON.stringify({ tenantId, entityKey: examined[examined.length - 1].entityKey })).toString('base64') : undefined,
    };
  }

  async batchGetItems(_c: unknown, keys: Array<{ tenantId: string; entityKey: string }>) {
    return this.rows.filter((r) => keys.some((k) => k.tenantId === r.tenantId && k.entityKey === r.entityKey));
  }
}

const ts = (minute: number) => new Date(Date.UTC(2026, 10, 1, 8, minute)).toISOString();
const audit = (minute: number, action: string, subjectUser = U, actor = 'admin-1', n = 0): Row => ({
  tenantId: T, entityKey: `AUDIT#PEOPLE#${ts(minute)}#a-${minute}-${n}`, entityType: 'PEOPLE_AUDIT', auditId: `a-${minute}-${n}`,
  occurredAt: ts(minute), action, actor: { userId: actor, kind: 'user' }, target: { type: 'USER', id: subjectUser }, subject: { userId: subjectUser },
});
const invite = (minute: number, kind = 'created'): Row => ({
  tenantId: T, entityKey: `USER#${U}#INVITE#${ts(minute)}#i-${minute}`, entityType: 'USER_INVITATION', invitationId: `i-${minute}`,
  userId: U, kind, sentAt: ts(minute), sentBy: 'admin-1', expiresAt: ts(minute + 60),
});
const login = (minute: number, status = 'success'): Row => ({
  tenantId: T, entityKey: `USER#${U}#LOGIN#${ts(minute)}`, entityType: 'LOGIN_HISTORY', userId: U, timestamp: ts(minute), status, deviceType: 'desktop',
});
const session = (id: string, minute: number, reason?: string, userId = U, status = 'revoked'): Row => ({
  tenantId: T, entityKey: `SESSION#${id}`, entityType: 'SESSION', userId, status, updatedAt: ts(minute), ...(reason && { revokedReason: reason }),
});
const admin: Row = { tenantId: T, entityKey: 'USER#admin-1', entityType: 'USER', userId: 'admin-1', firstName: 'Asha', lastName: 'Rai' };

async function everyPage(timeline: UserTimeline, limit: number) {
  const seen: Array<{ entryId: string; occurredAt: string; kind: string }> = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await timeline.page({} as never, T, U, { limit, cursor });
    seen.push(...page.items);
    cursor = page.lastEvaluatedKey;
    if (++pages > 200) throw new Error('the cursor did not advance');
  } while (cursor);
  return seen;
}

describe('access timeline (CORE-10.B01)', () => {
  it('merges the four sources, newest first, and names the people who acted', async () => {
    const table = new MemoryTable();
    table.put(admin, audit(1, 'USER_CREATED'), invite(2), login(5), audit(6, 'GLOBAL_ROLE_CHANGED'), session('s1', 7, 'role_change'), login(8, 'failed'));
    const page = await new UserTimeline(table as never).page({} as never, T, U, {});
    expect(page.items.map((e) => e.kind)).toEqual(['sign_in', 'sessions_revoked', 'audit', 'sign_in', 'invitation', 'audit']);
    expect(page.items[2]).toMatchObject({ kind: 'audit', actorName: 'Asha Rai', event: { action: 'GLOBAL_ROLE_CHANGED', subject: { userId: U } } });
    expect(page.items[4]).toMatchObject({ kind: 'invitation', sentByName: 'Asha Rai', invitation: { kind: 'created', sentBy: 'admin-1' } });
    expect(page.items[0]).toMatchObject({ kind: 'sign_in', outcome: 'failed', deviceType: 'desktop' });
    expect(page).toMatchObject({ hasMore: false, lastEvaluatedKey: undefined });
    expect(page.incomplete).toBeUndefined();
  });

  it('leaves out other people\'s audit rows and sessions, and live sessions', async () => {
    const table = new MemoryTable();
    table.put(audit(1, 'USER_CREATED', 'someone-else'), session('s1', 2, 'x', 'someone-else'), session('s2', 3, undefined, U, 'active'), audit(4, 'USER_UPDATED'));
    const page = await new UserTimeline(table as never).page({} as never, T, U, {});
    expect(page.items).toEqual([expect.objectContaining({ kind: 'audit', event: expect.objectContaining({ action: 'USER_UPDATED' }) })]);
  });

  it('after a login email change, the audit history under the person\'s former ids is part of their timeline', async () => {
    const table = new MemoryTable();
    table.put(audit(1, 'USER_CREATED', 'u-old'), audit(2, 'ROLE_GRANTED', 'u-old'), audit(3, 'LOGIN_REISSUED'), audit(4, 'USER_CREATED', 'someone-else'));
    const page = await new UserTimeline(table as never).page({} as never, T, U, {}, ['u-old']);
    expect(page.items.map((e) => (e as { event?: { action: string } }).event?.action)).toEqual(['LOGIN_REISSUED', 'ROLE_GRANTED', 'USER_CREATED']);
  });

  it('sessions ended together by one action are one entry', async () => {
    const table = new MemoryTable();
    table.put(session('s1', 9, 'user_suspended'), session('s2', 9, 'user_suspended'), session('s3', 9, 'user_suspended'), session('s4', 3));
    const page = await new UserTimeline(table as never).page({} as never, T, U, {});
    expect(page.items).toEqual([
      expect.objectContaining({ kind: 'sessions_revoked', count: 3, reason: 'user_suspended', occurredAt: ts(9) }),
      expect.objectContaining({ kind: 'sessions_revoked', count: 1, occurredAt: ts(3) }),
    ]);
  });

  it('paging by 2 returns every entry once, in order', async () => {
    const table = new MemoryTable();
    table.put(audit(1, 'USER_CREATED'), invite(2), login(3), login(4), audit(5, 'ROLE_ASSIGNED'), invite(6, 'resent'), session('s1', 7, 'r'), login(8));
    const all = await everyPage(new UserTimeline(table as never), 2);
    expect(all.map((e) => e.occurredAt)).toEqual([8, 7, 6, 5, 4, 3, 2, 1].map(ts));
    expect(new Set(all.map((e) => e.entryId)).size).toBe(8);
  });

  it('entries at the same instant are neither skipped nor repeated across pages', async () => {
    const table = new MemoryTable();
    table.put(audit(5, 'A', U, 'admin-1', 1), audit(5, 'B', U, 'admin-1', 2), audit(5, 'C', U, 'admin-1', 3), login(5), invite(5));
    const all = await everyPage(new UserTimeline(table as never), 2);
    expect(all).toHaveLength(5);
    expect(new Set(all.map((e) => e.entryId)).size).toBe(5);
  });

  it('a tenant with many audit rows about other people still yields every entry, a bounded read at a time', async () => {
    const table = new MemoryTable();
    for (let i = 0; i < 1500; i++) table.put(audit(30, 'ROLE_ASSIGNED', `other-${i}`, 'admin-1', i));
    table.put(audit(10, 'USER_CREATED'), login(20), audit(40, 'USER_UPDATED'));
    const timeline = new UserTimeline(table as never);
    const first = await timeline.page({} as never, T, U, { limit: 10 });
    expect(first.hasMore).toBe(true);
    expect(first.items.map((e) => e.occurredAt)).toEqual([ts(40)]);
    const all = await everyPage(timeline, 10);
    expect(all.map((e) => e.occurredAt)).toEqual([ts(40), ts(20), ts(10)]);
  });

  it('flags revoked sessions as incomplete when the session rows are too many to read', async () => {
    const table = new MemoryTable();
    for (let i = 0; i < 5001; i++) table.put(session(`other-${String(i).padStart(5, '0')}`, 1, 'x', 'someone-else'));
    table.put(login(2));
    const page = await new UserTimeline(table as never).page({} as never, T, U, {});
    expect(page.incomplete).toEqual(['sessions_revoked']);
    expect(page.items).toHaveLength(1);
  });

  it('a cursor that is not one of ours is 400', async () => {
    const timeline = new UserTimeline(new MemoryTable() as never);
    await expect(timeline.page({} as never, T, U, { cursor: 'not-base64-json' })).rejects.toBeInstanceOf(BadRequestException);
    const foreign = Buffer.from(JSON.stringify({ tenantId: T, entityKey: 'USER#u1' })).toString('base64');
    await expect(timeline.page({} as never, T, U, { cursor: foreign })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('an unknown user is 404', async () => {
    const ddb = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue(null) };
    const noop = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn()) });
    const svc = new UsersService(ddb as never, noop as never, noop as never, noop as never, noop as never, noop as never, noop as never);
    await expect(svc.timeline('nobody', {}, { tenantId: T, userId: 'admin-1', jwtToken: 'j' } as never)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('role table: TenantAdmin only', async () => {
    const expected = Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : 403]));
    const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
    expect(await roleTable(h, { controller: UsersController, handler: UsersController.prototype.timeline, params: { id: 'u1' } }, async () => undefined)).toEqual(expected);
  });
});
