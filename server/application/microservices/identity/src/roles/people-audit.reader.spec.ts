/**
 * CORE-4.B13: GET /audit/people — TenantAdmin reads every row; a Principal
 * reads their own school's rows only; filters, newest-first order and the
 * cursor.
 */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PeopleAuditReader } from './people-audit.reader';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const S2 = 'bbbbbbbb-0000-4000-8000-000000000002';

type Row = Record<string, any>;

function auditRow(n: number, subject: Row, action = 'ROLE_ASSIGNED'): Row {
  const occurredAt = `2026-11-${String(n).padStart(2, '0')}T00:00:00.000Z`;
  return {
    tenantId: T, entityKey: `AUDIT#PEOPLE#${occurredAt}#a${n}`, entityType: 'PEOPLE_AUDIT', auditId: `a${n}`, occurredAt, createdAt: occurredAt,
    action, actor: { userId: 'admin-1', kind: 'user' }, target: { type: subject.schoolId ? 'ROLE_ASSIGNMENT' : 'USER', id: `t${n}` }, subject,
  };
}

/** The identity table calls the reader makes: getItem, and a prefix query read newest first with the filters it builds. */
function table(rows: Row[]) {
  const byKey = new Map(rows.map((r) => [`${r.tenantId}|${r.entityKey}`, r]));
  return {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, tenantId: string, key: string) => byKey.get(`${tenantId}|${key}`) ?? null),
    query: jest.fn(async (_c: unknown, tenantId: string, prefix: string, _f: string, values: Row, _n: unknown, limit: number, startKey?: Row, forward?: boolean) => {
      let items = rows.filter((r) => r.tenantId === tenantId && r.entityKey.startsWith(prefix)).sort((a, b) => a.entityKey.localeCompare(b.entityKey));
      if (forward === false) items.reverse();
      if (startKey) items = items.slice(items.findIndex((r) => r.entityKey === startKey.entityKey) + 1);
      const page = items.slice(0, limit);
      const more = items.length > limit;
      const matched = page.filter((r) =>
        (values[':type'] === undefined ? r.isActive === true : r.entityType === values[':type'])
        && ['userId', 'staffId', 'studentId', 'schoolId'].every((f) => values[`:${f}`] === undefined || r.subject[f] === values[`:${f}`])
        && (values[':me'] === undefined || r.actor.userId === values[':me'] || r.subject.userId === values[':me'])
        && (values[':from'] === undefined || r.occurredAt >= values[':from'])
        && (values[':to'] === undefined || r.occurredAt <= values[':to']));
      const last = page.at(-1);
      return {
        items: matched,
        lastEvaluatedKey: more && last ? Buffer.from(JSON.stringify({ tenantId: last.tenantId, entityKey: last.entityKey })).toString('base64') : undefined,
        hasMore: more,
      };
    }),
  };
}

const roleRow = (userId: string, schoolId: string, over: Row = {}): Row => ({
  tenantId: T, entityKey: `USER#${userId}#ROLE#${schoolId}`, entityType: 'ROLE_ASSIGNMENT', userId, schoolId, role: 'Principal', isActive: true, ...over,
});

const ROWS = [
  auditRow(1, { userId: 'u1', schoolId: S1, staffId: 'staff-1' }),
  auditRow(2, { userId: 'u2', schoolId: S2 }),
  auditRow(3, { userId: 'u1' }, 'USER_UPDATED'),
  auditRow(4, { userId: 'u3', schoolId: S1, studentId: 'student-9' }, 'ROLE_GRANTED_GUARDIAN'),
  auditRow(5, { userId: 'u1', schoolId: S1, staffId: 'staff-1' }, 'ROLE_CHANGED'),
];
const ROLES = [
  roleRow('principal-s1', S1),
  roleRow('teacher-s1', S1, { role: 'Teacher' }),
  roleRow('vp-s1', S1, { role: 'VicePrincipal' }),
  roleRow('principal-expired', S1, { expiresAt: '2020-01-01T00:00:00.000Z' }),
  roleRow('principal-inactive', S1, { isActive: false }),
];
const ctx = (userId: string, globalRole = 'TenantUser') => ({ tenantId: T, userId, email: '', globalRole, jwtToken: 'j' }) as never;
const reader = () => new PeopleAuditReader(table([...ROWS, ...ROLES]) as never);
const ids = (r: { items: Array<{ auditId: string }> }) => r.items.map((i) => i.auditId);

describe('GET /audit/people (CORE-4.B13)', () => {
  it('TenantAdmin reads every row, newest first, without storage fields', async () => {
    const got = await reader().list({}, ctx('admin-1', 'TenantAdmin'));
    expect(ids(got)).toEqual(['a5', 'a4', 'a3', 'a2', 'a1']);
    expect(got.items[0]).not.toHaveProperty('entityKey');
    expect(got.items[0]).not.toHaveProperty('tenantId');
    expect(got.hasMore).toBe(false);
  });

  it('a Principal reads only their own school\'s rows, and must name the school', async () => {
    expect(ids(await reader().list({ schoolId: S1 }, ctx('principal-s1')))).toEqual(['a5', 'a4', 'a1']);
    await expect(reader().list({}, ctx('principal-s1'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(reader().list({ schoolId: S2 }, ctx('principal-s1'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it.each(['teacher-s1', 'vp-s1', 'principal-expired', 'principal-inactive', 'nobody'])('%s: 403 PEOPLE_AUDIT_FORBIDDEN', async (userId) => {
    const err = await reader().list({ schoolId: S1 }, ctx(userId)).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({ code: 'PEOPLE_AUDIT_FORBIDDEN' });
  });

  it('filters by user, staff, student and a date range', async () => {
    const admin = ctx('admin-1', 'TenantAdmin');
    expect(ids(await reader().list({ userId: 'u1' }, admin))).toEqual(['a5', 'a3', 'a1']);
    expect(ids(await reader().list({ staffId: 'staff-1' }, admin))).toEqual(['a5', 'a1']);
    expect(ids(await reader().list({ studentId: 'student-9' }, admin))).toEqual(['a4']);
    expect(ids(await reader().list({ from: '2026-11-02T00:00:00.000Z', to: '2026-11-04T00:00:00.000Z' }, admin))).toEqual(['a4', 'a3', 'a2']);
  });

  it('pages with a cursor, without repeating or skipping a row', async () => {
    const admin = ctx('admin-1', 'TenantAdmin');
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = await reader().list({ limit: 2, ...(cursor && { cursor }) }, admin);
      seen.push(...ids(page));
      if (!page.hasMore) break;
      cursor = page.lastEvaluatedKey;
    }
    expect(seen).toEqual(['a5', 'a4', 'a3', 'a2', 'a1']);
  });

  it('a cursor from another tenant is refused', async () => {
    const foreign = Buffer.from(JSON.stringify({ tenantId: 'other-tenant', entityKey: ROWS[0].entityKey })).toString('base64');
    await expect(reader().list({ cursor: foreign }, ctx('admin-1', 'TenantAdmin'))).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('GET /audit/people?scope=mine', () => {
  it('any signed-in user reads the rows they made or that are about them, and no others', async () => {
    const mine = await reader().list({}, ctx('u1'), { mine: true });
    expect(ids(mine)).toEqual(['a5', 'a3', 'a1']);
    const none = await reader().list({}, ctx('nobody'), { mine: true });
    expect(none.items).toEqual([]);
  });

  it('includes rows the caller made as the actor', async () => {
    const out = await reader().list({}, ctx('admin-1'), { mine: true });
    expect(out.items).toHaveLength(5);
  });

  it('a userId filter cannot widen it to someone else', async () => {
    const out = await reader().list({ userId: 'u2' }, ctx('u1'), { mine: true });
    expect(ids(out)).toEqual(['a5', 'a3', 'a1']);
  });

  it('without mine a non-admin still needs the principal role', async () => {
    await expect(reader().list({ schoolId: S1 }, ctx('teacher-s1'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  describe('portal roles', () => {
    const detailed = { ...auditRow(6, { userId: 'portal-1', schoolId: S1 }, 'ROLE_GRANTED_GUARDIAN'), reason: 'internal note', before: { role: 'x' }, after: { role: 'Parent' } };
    const mk = (extra: Row[]) => new PeopleAuditReader(table([...ROWS, detailed, ...ROLES, ...extra]) as never);

    it('a parent or student reading their own trail gets no reason, before or after', async () => {
      const out = await mk([roleRow('portal-1', S1, { role: 'Parent' })]).list({}, ctx('portal-1'), { mine: true });
      expect(out.items).toHaveLength(1);
      expect(out.items[0]).not.toHaveProperty('reason');
      expect(out.items[0]).not.toHaveProperty('before');
      expect(out.items[0]).not.toHaveProperty('after');
      expect(out.items[0].action).toBe('ROLE_GRANTED_GUARDIAN');
    });

    it('a staff member keeps the full detail of their own trail', async () => {
      const staffRow = { ...detailed, subject: { userId: 'teacher-s1', schoolId: S1 }, auditId: 'a7', entityKey: 'AUDIT#PEOPLE#2026-11-07T00:00:00.000Z#a7' };
      const out = await new PeopleAuditReader(table([staffRow, ...ROLES]) as never).list({}, ctx('teacher-s1'), { mine: true });
      expect(out.items[0]).toMatchObject({ reason: 'internal note', before: { role: 'x' } });
    });
  });
});
