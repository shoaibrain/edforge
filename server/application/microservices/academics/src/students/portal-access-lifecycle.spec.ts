/**
 * CORE-11.B01 (LC-13, LC-14; POL-05) — portal access follows the student: a
 * transfer moves the guardians' and the student's access to the new school;
 * a withdrawal or graduation ends it once the POL-05 window closes, unless
 * the student came back.
 */
import { Logger } from '@nestjs/common';
import { detailSignatureValid } from '@app/common-utils';
import {
  ACCESS_WINDOW_DAYS,
  accessExpiryItem,
  AccessExpiryHandler,
  GUARDIAN_ACCESS_EXPIRY,
  PORTAL_ACCESS_CHANGED,
  PortalAccessChangedPublisher,
  guardianGrantItem,
  portalUsers,
  transferAccessItems,
} from './portal-access-lifecycle';
import { newOutboxItem } from '@app/common-utils';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { PromotionCommitService } from '../promotion/promotion-commit.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const T = 'tenant-a';
const S = 'student-1';
const student = {
  studentId: S, primarySchoolId: 'school-old', status: 'withdrawn', version: 3, portalUserId: 'student-user',
  guardians: [
    { guardianId: 'g1', userId: 'mother', firstName: 'Sita', lastName: 'Rai', linkStatus: 'linked', hasPortalAccess: true },
    { guardianId: 'g2', userId: 'father', firstName: 'Ram', lastName: 'Rai', hasPortalAccess: true },
    { guardianId: 'g3', firstName: 'Gita', lastName: 'Rai', hasPortalAccess: false },
    { guardianId: 'g4', userId: 'mother', firstName: 'Sita', lastName: 'Rai', hasPortalAccess: true },
  ],
};

describe('who has portal access to a student', () => {
  it('each linked guardian once, as Parent, and the student\'s own login, as Student', () => {
    expect(portalUsers(student as never)).toEqual([
      { userId: 'mother', role: 'Parent' }, { userId: 'father', role: 'Parent' }, { userId: 'student-user', role: 'Student' },
    ]);
  });
});

describe('a transfer moves access (CORE-11.B01)', () => {
  it('moves the link rows that exist and queues one access change per portal user, naming both schools', () => {
    const items = transferAccessItems('table', T, student as never, 'school-old', 'school-new', new Date('2026-11-17T00:00:00Z'), new Set(['mother']));
    const moves = items.filter((i) => i.Update);
    expect(moves).toEqual([expect.objectContaining({ Update: expect.objectContaining({
      Key: { tenantId: T, entityKey: `GUARDIAN_LINK#mother#${S}` }, UpdateExpression: 'SET schoolId = :to', ConditionExpression: 'attribute_exists(entityKey)', ExpressionAttributeValues: { ':to': 'school-new' },
    }) })]);
    const changes = items.filter((i) => i.Put).map((i) => i.Put!.Item as Record<string, any>);
    expect(changes.map((c) => [c.kind, c.payload.userId, c.payload.role, c.payload.fromSchoolId, c.payload.toSchoolId, c.payload.linkedAt])).toEqual([
      [PORTAL_ACCESS_CHANGED, 'mother', 'Parent', 'school-old', 'school-new', '2026-11-17T00:00:00.000Z'],
      [PORTAL_ACCESS_CHANGED, 'father', 'Parent', 'school-old', 'school-new', '2026-11-17T00:00:00.000Z'],
      [PORTAL_ACCESS_CHANGED, 'student-user', 'Student', 'school-old', 'school-new', '2026-11-17T00:00:00.000Z'],
    ]);
    expect(items.filter((i) => i.Put).every((i) => i.Put!.ConditionExpression === 'attribute_not_exists(entityKey)')).toBe(true);
  });
});

describe('a withdrawal or graduation ends access after the window (CORE-11.B01)', () => {
  it('the expiry item falls due when the POL-05 window closes', () => {
    const item = accessExpiryItem(T, { studentId: S, schoolId: 'school-old', reason: 'withdrawn' }, '2026-11-01');
    expect(ACCESS_WINDOW_DAYS).toBe(90);
    expect(item).toMatchObject({ kind: GUARDIAN_ACCESS_EXPIRY, status: 'pending', nextAttemptAt: '2027-01-30T00:00:00.000Z', gsi15sk: '2027-01-30T00:00:00.000Z' });
  });

  function expiry(stored: unknown, enrollments: unknown[]) {
    const ddb = {
      getTableName: () => 'table',
      getSystemClient: () => ({}),
      getItem: jest.fn().mockResolvedValue(stored),
      queryGSI: jest.fn().mockResolvedValue({ items: enrollments }),
      transactWrite: jest.fn().mockResolvedValue(undefined),
    };
    return { handler: new AccessExpiryHandler(ddb as never), ddb };
  }
  const due = () => accessExpiryItem(T, { studentId: S, schoolId: 'school-old', reason: 'withdrawn' }, '2026-11-01');
  beforeEach(() => { for (const l of ['log', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('a student who came back keeps everyone\'s access', async () => {
    const { handler, ddb } = expiry(student, [{ tenantId: T, schoolId: 'school-old', status: 'enrolled' }]);
    await expect(handler.handle(due())).resolves.toBe('still-enrolled');
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(ddb.queryGSI.mock.calls[0][6]).toEqual({ ':tenantId': T, ':schoolId': 'school-old' });
  });

  it('ending a link also clears the guardian\'s Contact login when no sibling is still linked (#1625)', async () => {
    const C = 'c1c1c1c1-0000-4000-8000-000000000001';
    const withContact = { ...student, guardians: [{ ...student.guardians[0], contactId: C }, ...student.guardians.slice(1)] };
    const { handler, ddb } = expiry(withContact, [{ tenantId: T, schoolId: 'school-old', status: 'withdrawn' }]);
    ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key === `CONTACT#${C}` ? { contactId: C, loginUserId: withContact.guardians[0].userId } : withContact));
    ddb.queryGSI.mockImplementation(async (_c: unknown, _i: string, pk: string) => ({ items: pk === `CONTACT#${C}` ? [] : [{ tenantId: T, schoolId: 'school-old', status: 'withdrawn' }] }));
    (ddb as any).batchGetItems = jest.fn().mockResolvedValue([]);
    await expect(handler.handle(due(), new Date('2027-01-30T00:00:00Z'))).resolves.toBe('ended');
    const items = ddb.transactWrite.mock.calls[0][1];
    expect(items[items.length - 1].Update).toMatchObject({ Key: { tenantId: T, entityKey: `CONTACT#${C}` }, ConditionExpression: 'loginUserId = :uid' });
  });

  it('a student still gone: guardians unlinked (rows deleted, userId cleared) and every grant ended, in one write', async () => {
    const { handler, ddb } = expiry(student, [{ tenantId: T, schoolId: 'school-old', status: 'withdrawn' }]);
    await expect(handler.handle(due(), new Date('2027-01-30T00:00:00Z'))).resolves.toBe('ended');
    const items = ddb.transactWrite.mock.calls[0][1];
    const update = items[0].Update;
    expect(update.ConditionExpression).toContain('#version = :v');
    expect(update.ExpressionAttributeValues[':v']).toBe(3);
    expect(update.ExpressionAttributeValues[':g'].map((g: { userId?: string; hasPortalAccess: boolean }) => [g.userId, g.hasPortalAccess])).toEqual([
      [undefined, false], [undefined, false], [undefined, false], [undefined, false],
    ]);
    expect(items.filter((i: { Delete?: unknown }) => i.Delete).map((i: { Delete: { Key: { entityKey: string } } }) => i.Delete.Key.entityKey)).toEqual([`GUARDIAN_LINK#mother#${S}`, `GUARDIAN_LINK#father#${S}`]);
    const changes = items.filter((i: { Put?: unknown }) => i.Put).map((i: { Put: { Item: { payload: Record<string, unknown> } } }) => i.Put.Item.payload);
    expect(changes).toEqual([
      { userId: 'mother', studentId: S, role: 'Parent', fromSchoolId: 'school-old' },
      { userId: 'father', studentId: S, role: 'Parent', fromSchoolId: 'school-old' },
      { userId: 'student-user', studentId: S, role: 'Student', fromSchoolId: 'school-old' },
    ]);
  });

  it('a student who no longer exists, or a malformed item, ends without a write', async () => {
    const gone = expiry(null, []);
    await expect(gone.handler.handle(due())).resolves.toBe('gone');
    await expect(gone.handler.handle(newOutboxItem(T, GUARDIAN_ACCESS_EXPIRY, { nope: true }))).resolves.toBe('malformed');
    expect(gone.ddb.transactWrite).not.toHaveBeenCalled();
  });
});

describe('PortalAccessChanged publisher (CORE-11.B01)', () => {
  const ENV = { EVENT_BUS_NAME: 'bus', JOB_CONTEXT_KEY: 'k' };
  function publisher(linkRowsAtFrom: number) {
    const query = jest.fn().mockResolvedValue({ Items: Array.from({ length: linkRowsAtFrom }, () => ({})) });
    const ddb = { getTableName: () => 'table', getSystemClient: () => ({ send: query }) };
    const send = jest.fn().mockResolvedValue({ FailedEntryCount: 0 });
    return { p: new PortalAccessChangedPublisher(ddb as never, ENV, { send } as never), query, send };
  }
  beforeEach(() => { for (const l of ['log', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('a guardian\'s move is signed, names both schools, forwards linkedAt, and counts the links left at the old one', async () => {
    const { p, send } = publisher(1);
    const linkedAt = '2026-11-17T00:00:00.000Z';
    const d = await p.handle(newOutboxItem(T, PORTAL_ACCESS_CHANGED, { userId: 'mother', studentId: S, role: 'Parent', fromSchoolId: 'school-old', toSchoolId: 'school-new', linkedAt }));
    expect(d).toMatchObject({ eventType: 'PortalAccessChanged', tenantId: T, userId: 'mother', role: 'Parent', fromSchoolId: 'school-old', toSchoolId: 'school-new', linkedAt, remainingLinkedStudentsAtFromSchool: 1 });
    expect(detailSignatureValid(d as Record<string, unknown>, 'k')).toBe(true);
    const [entry] = (send.mock.calls[0][0].params ?? send.mock.calls[0][0].input).Entries;
    expect(entry).toMatchObject({ Source: 'edforge.academics-service', DetailType: 'PortalAccessChanged', EventBusName: 'bus' });
  });

  it('the student\'s own ending carries no new school and no link count', async () => {
    const { p, query } = publisher(5);
    const d = await p.handle(newOutboxItem(T, PORTAL_ACCESS_CHANGED, { userId: 'student-user', studentId: S, role: 'Student', fromSchoolId: 'school-old' }));
    expect(d).toMatchObject({ role: 'Student', remainingLinkedStudentsAtFromSchool: 0 });
    expect(d).not.toHaveProperty('toSchoolId');
    expect(query).not.toHaveBeenCalled();
  });

  it('a link grant (same school both sides) is published grant-only while the link row exists', async () => {
    const { p, query, send } = publisher(3);
    query.mockResolvedValueOnce({ Item: { entityKey: 'GUARDIAN_LINK#mother#student-1' } });
    const item = guardianGrantItem(T, 'mother', S, 'school-1');
    expect(item.payload).toMatchObject({ userId: 'mother', studentId: S, role: 'Parent', fromSchoolId: 'school-1', toSchoolId: 'school-1' });
    const d = await p.handle(item);
    expect(d).toMatchObject({ role: 'Parent', fromSchoolId: 'school-1', toSchoolId: 'school-1', remainingLinkedStudentsAtFromSchool: 0, linkedAt: item.payload.linkedAt });
    expect(Number.isFinite(Date.parse(String(item.payload.linkedAt)))).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0].input ?? query.mock.calls[0][0].params).toMatchObject({ Key: { tenantId: T, entityKey: 'GUARDIAN_LINK#mother#student-1' }, ConsistentRead: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a link grant whose link was undone before it ran is dropped, not published', async () => {
    const { p, query, send } = publisher(0);
    query.mockResolvedValueOnce({});
    await expect(p.handle(guardianGrantItem(T, 'mother', S, 'school-1'))).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('a rejected publish throws so the outbox retries; a malformed payload is dropped', async () => {
    const { p, send } = publisher(0);
    send.mockResolvedValueOnce({ FailedEntryCount: 1, Entries: [{ ErrorCode: 'Throttled' }] });
    await expect(p.handle(newOutboxItem(T, PORTAL_ACCESS_CHANGED, { userId: 'mother', studentId: S, role: 'Parent', fromSchoolId: 'school-old' }))).rejects.toThrow('Throttled');
    await expect(p.handle(newOutboxItem(T, PORTAL_ACCESS_CHANGED, { role: 'Admin' }))).resolves.toBeUndefined();
  });
});

describe('enrollment writes behind guardianAccessLifecycle (CORE-11.B01)', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = '{}'; });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  function enrollmentService() {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'table',
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
        if (key.startsWith('ENROLLMENT#')) return { tenantId: T, studentId: S, schoolId: 'school-old', academicYearId: 'ay', status: 'enrolled', gradeLevel: '5' };
        if (key.startsWith('STUDENT#')) return student;
        if (key === `GUARDIAN_LINK#mother#${S}`) return { entityKey: key };
        return null;
      }),
      updateItem: jest.fn().mockResolvedValue({ tenantId: T, studentId: S, status: 'withdrawn' }),
      putItem: jest.fn().mockResolvedValue(undefined),
      transactWrite: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue({ items: [] }),
      queryGSI: jest.fn().mockResolvedValue({ items: [] }),
    };
    const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), isStudentInScope: jest.fn().mockReturnValue(true) };
    const events = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
    const http = { post: jest.fn().mockResolvedValue({}) };
    const identity = { getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'ay-new', status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }]) };
    return { svc: new EnrollmentService(ddb as never, identity as never, dataScope as never, events as never, http as never, new AcademicAuditService(ddb as never)), ddb };
  }
  const transfer = { newSchoolId: 'school-new', effectiveDate: '2026-11-01', reason: 'moved' } as never;
  const ctx = { tenantId: T, userId: 'admin', jwtToken: 'j', role: 'TenantAdmin' } as never;

  it('flag on: the transfer\'s one write also moves the link rows and queues the access changes', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { guardianAccessLifecycle: 'on' } });
    const { svc, ddb } = enrollmentService();
    await svc.transferStudent('school-old', 'ay', S, transfer, ctx);
    const items = ddb.transactWrite.mock.calls[0][1];
    // + the ACAD-5.B11 audit row, last.
    expect(items).toHaveLength(3 + 1 + 3 + 1);
    expect(items[3].Update.Key.entityKey).toBe(`GUARDIAN_LINK#mother#${S}`);
    expect(items.slice(4, 7).map((i: { Put: { Item: { kind: string } } }) => i.Put.Item.kind)).toEqual([PORTAL_ACCESS_CHANGED, PORTAL_ACCESS_CHANGED, PORTAL_ACCESS_CHANGED]);
    expect(items[7].Put.Item.entityType).toBe('ACADEMIC_AUDIT');
  });

  it('flag off: the transfer writes only its three items and its audit row (ACAD-5.B11)', async () => {
    const { svc, ddb } = enrollmentService();
    await svc.transferStudent('school-old', 'ay', S, transfer, ctx);
    expect(ddb.transactWrite.mock.calls[0][1]).toHaveLength(3 + 1);
  });

  it('flag on: a withdrawal schedules the access expiry; off, it does not', async () => {
    const withdraw = { withdrawalDate: '2026-11-01', reason: 'moved away' } as never;
    const off = enrollmentService();
    await off.svc.withdrawStudent('school-old', 'ay', S, withdraw, ctx).catch(() => undefined);
    expect(off.ddb.putItem.mock.calls.filter((c: unknown[]) => (c[1] as { kind?: string }).kind === GUARDIAN_ACCESS_EXPIRY)).toHaveLength(0);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { guardianAccessLifecycle: 'on' } });
    const on = enrollmentService();
    await on.svc.withdrawStudent('school-old', 'ay', S, withdraw, ctx).catch(() => undefined);
    const scheduled = on.ddb.putItem.mock.calls.map((c: unknown[]) => c[1] as Record<string, any>).filter((i) => i.kind === GUARDIAN_ACCESS_EXPIRY);
    expect(scheduled).toEqual([expect.objectContaining({ payload: { studentId: S, schoolId: 'school-old', reason: 'withdrawn' }, nextAttemptAt: '2027-01-30T00:00:00.000Z' })]);
  });
});

describe('promotion commit behind guardianAccessLifecycle (CORE-11.B01)', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = '{}'; });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const ay1 = (enrollmentId: string, studentId: string) => ({ tenantId: T, enrollmentId, studentId, schoolId: 'school-old', academicYearId: 'ay-1', gradeLevel: '10', status: 'enrolled', version: 1 });
  function promotion() {
    const pre = [ay1('e-grad', 'student-grad'), ay1('e-kept', 'student-kept')];
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'table',
      queryGSI: jest.fn(async () => ({ items: pre, hasMore: false })),
      getItem: jest.fn(async (...args: unknown[]) => pre.find((e) => String(args[2]).endsWith(`#${e.studentId}`)) ?? null),
      transactWrite: jest.fn().mockResolvedValue(undefined),
      putItem: jest.fn().mockResolvedValue(undefined),
    };
    const events = { publishEnrollmentPromoted: jest.fn().mockResolvedValue(undefined) };
    return { svc: new PromotionCommitService(ddb as never, events as never, new AcademicAuditService(ddb as never)), ddb };
  }
  const decisions = { decisions: [{ enrollmentId: 'e-grad', decision: 'graduated' }, { enrollmentId: 'e-kept', decision: 'retained' }] } as never;
  const ctx = { tenantId: T, userId: 'admin', jwtToken: 'j', role: 'TenantAdmin' } as never;

  it('flag on: a graduation schedules the access expiry; a retained student does not', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { guardianAccessLifecycle: 'on' } });
    const { svc, ddb } = promotion();
    await svc.commit('school-old', 'ay-1', 'ay-2', decisions, ctx);
    expect(ddb.putItem.mock.calls.map((c: unknown[]) => (c[1] as { payload: unknown }).payload)).toEqual([{ studentId: 'student-grad', schoolId: 'school-old', reason: 'graduated' }]);
  });

  it('flag off: nothing is scheduled', async () => {
    const { svc, ddb } = promotion();
    await svc.commit('school-old', 'ay-1', 'ay-2', decisions, ctx);
    expect(ddb.putItem).not.toHaveBeenCalled();
  });
});
