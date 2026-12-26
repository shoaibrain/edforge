/**
 * #2200 — who the caller may start a conversation with: the same rules the
 * start path enforces, from live school records, minimal fields, searchable
 * and paged, behind acadConversationRecipients.
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import { ConversationsService } from './conversations.service';

const TENANT = 'tenant-a';
const SCHOOL = '33333333-0000-4000-8000-000000000001';
const OTHER_SCHOOL = '33333333-0000-4000-8000-000000000002';
const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ME = sid(1);
const KID = sid(50);
const KID2 = sid(51);
const NOT_TAUGHT = sid(52);
const G1 = sid(60);
const G2 = sid(61);
const SEC = sid(70);
const SEC_OTHER = sid(71);
const context = { tenantId: TENANT, userId: G1, jwtToken: 'j', role: 'User' } as never;

const saved = process.env.CORE_FLAGS_JSON;
const flags = (on: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: on }); };
afterEach(() => {
  if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = saved;
});

const student = (id: string, firstName: string, guardians: Array<Record<string, unknown>>, status = 'active') => ({
  tenantId: TENANT, entityKey: EntityKeyBuilder.student(id), studentId: id, firstName, lastName: 'Ortiz', status, guardians,
});
const staffRow = (n: number, firstName: string, over: Record<string, unknown> = {}) => ({
  staffId: sid(n), firstName, lastSurname: 'Lee', role: 'teacher', employmentStatus: 'active', primarySchoolId: SCHOOL, email: 'not-returned@example.com', phone: '000', ...over,
});

function build(opts: { party?: string; studentIds?: string[]; staffPages?: Array<{ items: unknown[]; hasMore: boolean; lastEvaluatedKey?: string }>; staffError?: Error; teachers?: Record<string, string[]>; staffById?: Record<string, unknown>; restricted?: string[] } = {}) {
  const students: Record<string, unknown> = {
    [EntityKeyBuilder.student(KID)]: student(KID, 'Leo', [{ userId: G1, firstName: 'Maya', lastName: 'Ortiz', phone: '111', email: 'm@example.com' }, { userId: G2, firstName: 'Dan', lastName: 'Ortiz' }, { firstName: 'No', lastName: 'Login' }]),
    [EntityKeyBuilder.student(KID2)]: student(KID2, 'Ana', [{ userId: G1, firstName: 'Maya', lastName: 'Ortiz' }]),
    [EntityKeyBuilder.student(NOT_TAUGHT)]: student(NOT_TAUGHT, 'Zed', [{ userId: sid(62), firstName: 'Zoe', lastName: 'Zed' }]),
  };
  for (const row of Object.values(students) as Array<{ guardians: Array<Record<string, unknown>> }>) {
    row.guardians = row.guardians.map((g) => (opts.restricted?.includes(g.userId as string) ? { ...g, contactRestricted: true } : g));
  }
  const sections = [
    { entityType: 'SECTION', sectionId: SEC, schoolId: SCHOOL, staff: [{ staffId: ME, classroomPosition: 'TeacherOfRecord' }] },
    { entityType: 'SECTION', sectionId: SEC_OTHER, schoolId: SCHOOL, staff: [{ staffId: sid(9), classroomPosition: 'TeacherOfRecord' }] },
    { entityType: 'SECTION', sectionId: sid(72), schoolId: SCHOOL, staff: [{ staffId: ME, classroomPosition: 'TeacherOfRecord', beginDate: '2099-01-01' }] },
  ];
  const enrolments: Record<string, unknown[]> = {
    [SEC]: [{ sectionId: SEC, schoolId: SCHOOL, studentId: KID, beginDate: '2026-08-01' }, { sectionId: SEC, schoolId: SCHOOL, studentId: KID2, beginDate: '2099-01-01' }],
    [SEC_OTHER]: [{ sectionId: SEC_OTHER, schoolId: SCHOOL, studentId: NOT_TAUGHT }],
    [sid(72)]: [{ sectionId: sid(72), schoolId: SCHOOL, studentId: NOT_TAUGHT }],
  };
  const ddb = {
    getSystemClient: () => ({}),
    query: jest.fn(async () => ({ items: Object.values(students) })),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => students[key] ?? null),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => students[k.entityKey]).filter(Boolean)),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, prefix: string) => {
      if (prefix === 'SECTION#') return { items: sections };
      const sectionId = /^SEC_ENROLL#(.+)#$/.exec(prefix)?.[1] ?? '';
      return { items: enrolments[sectionId] ?? [] };
    }),
  };
  const staffById: Record<string, unknown> = opts.staffById ?? { [sid(5)]: staffRow(5, 'Ben', { photoUrl: '/staff/x/photo?v=1' }), [sid(6)]: staffRow(6, 'Cara', { role: 'nurse' }) };
  const identity = {
    getTenantTimezone: jest.fn(async () => 'America/New_York'),
    getSchoolStaff: jest.fn(async (_s: string, _c: unknown, f: { cursor?: string }) => {
      if (opts.staffError) throw opts.staffError;
      const pages = opts.staffPages ?? [{ items: [staffRow(1, 'Me'), staffRow(2, 'Ruth', { role: 'accountant' }), staffRow(3, 'Gone', { employmentStatus: 'terminated' }), staffRow(4, 'Away', { primarySchoolId: OTHER_SCHOOL }), staffRow(7, 'Wes', { employmentStatus: undefined, status: 'active', projection: 'directory' })], hasMore: false }];
      return pages[f.cursor ? Number(f.cursor) : 0];
    }),
    getStaffIfExists: jest.fn(async (id: string) => staffById[id] ?? null),
    getStaffNames: jest.fn(async (_school: string, ids: string[]) => new Map(ids.filter((id) => staffById[id]).map((id) => {
      const row = staffById[id] as { firstName: string; lastSurname: string; role: string };
      return [id, { name: `${row.firstName} ${row.lastSurname}`, role: row.role }];
    }))),
  };
  const party = { party: jest.fn().mockResolvedValue(opts.party ?? `staff:${ME}`) };
  const dataScope = { resolveScope: jest.fn(async () => ({ role: 'Teacher', studentIds: opts.studentIds ?? [] })) };
  const teachers = opts.teachers ?? { [KID]: [sid(5), sid(6), sid(8)], [KID2]: [sid(5)] };
  const childTeachers = { teachingStaffIds: jest.fn(async (studentId: string) => new Set(teachers[studentId] ?? [])) };
  const svc = new ConversationsService(ddb as never, party as never, identity as never, {} as never, dataScope as never, childTeachers as never, {} as never, {} as never);
  return { svc, ddb, identity, childTeachers };
}

const names = (r: { items: Array<{ name: string; about?: { name: string } }> }) => r.items.map((i) => (i.about ? `${i.name} / ${i.about.name}` : i.name));

describe('GET /messages/conversations/recipients', () => {
  it('404s with acadConversationRecipients off, before reading anything', async () => {
    flags({});
    const { svc, identity } = build();
    await expect(svc.recipients({ schoolId: SCHOOL }, context)).rejects.toBeInstanceOf(NotFoundException);
    expect(identity.getSchoolStaff).not.toHaveBeenCalled();
  });

  it('staff: current colleagues at the school (not self, not gone, not elsewhere), and the families of children they teach today', async () => {
    flags({ acadConversationRecipients: 'on' });
    const { svc } = build();
    const r = await svc.recipients({ schoolId: SCHOOL }, context);
    expect(names(r)).toEqual(['Dan Ortiz / Leo Ortiz', 'Leo Ortiz / Leo Ortiz', 'Maya Ortiz / Leo Ortiz', 'Ruth Lee', 'Wes Lee']);
    expect(r.items.find((i) => i.name === 'Ruth Lee')).toEqual({ party: { kind: 'staff', id: sid(2) }, kind: 'staff', name: 'Ruth Lee', role: 'accountant' });
    expect(r.items.find((i) => i.name === 'Maya Ortiz')).toEqual({ party: { kind: 'guardian', id: G1 }, kind: 'guardian', name: 'Maya Ortiz', about: { studentId: KID, name: 'Leo Ortiz' } });
    expect(r.items.find((i) => i.kind === 'student')).toEqual({ party: { kind: 'student', id: KID }, kind: 'student', name: 'Leo Ortiz', about: { studentId: KID, name: 'Leo Ortiz' } });
    expect(JSON.stringify(r)).not.toMatch(/example\.com|phone|111|Zed|Ana/);
    expect(r.partial).toBeUndefined();
  });

  it('staff: a guardian under a custody or no-contact restriction is never listed, and a child who has left brings no one', async () => {
    flags({ acadConversationRecipients: 'on' });
    const h = build();
    const rows = (await h.ddb.batchGetItems({}, [{ entityKey: EntityKeyBuilder.student(KID) }])) as Array<{ guardians: Array<Record<string, unknown>>; status: string }>;
    rows[0].guardians = rows[0].guardians.map((g) => (g.userId === G2 ? { ...g, contactRestricted: true } : g));
    expect(names(await h.svc.recipients({ schoolId: SCHOOL }, context))).toEqual(['Leo Ortiz / Leo Ortiz', 'Maya Ortiz / Leo Ortiz', 'Ruth Lee', 'Wes Lee']);
    rows[0].status = 'withdrawn';
    expect(names(await h.svc.recipients({ schoolId: SCHOOL }, context))).toEqual(['Ruth Lee', 'Wes Lee']);
  });

  it('staff: a guardian marked "no contact" only on a brother or sister the teacher does not teach is not offered', async () => {
    flags({ acadConversationRecipients: 'on' });
    const h = build();
    const other = (await h.ddb.getItem({}, TENANT, EntityKeyBuilder.student(NOT_TAUGHT))) as { guardians: Array<Record<string, unknown>> };
    other.guardians = [{ firstName: 'Maya', lastName: 'Ortiz', email: 'M@example.com', contactRestricted: true }];
    expect(names(await h.svc.recipients({ schoolId: SCHOOL }, context))).toEqual(['Dan Ortiz / Leo Ortiz', 'Leo Ortiz / Leo Ortiz', 'Ruth Lee', 'Wes Lee']);
  });

  it('staff: nothing is offered when whether a parent is marked cannot be read', async () => {
    flags({ acadConversationRecipients: 'on' });
    const h = build();
    h.ddb.query.mockRejectedValueOnce(new Error('throttled'));
    await expect(h.svc.recipients({ schoolId: SCHOOL }, context)).rejects.toThrow('throttled');
  });

  it('staff: a failed staff directory read still lists the families, marked partial', async () => {
    flags({ acadConversationRecipients: 'on' });
    const { svc } = build({ staffError: new Error('down') });
    const r = await svc.recipients({ schoolId: SCHOOL }, context);
    expect(r.partial).toBe(true);
    expect(r.items.every((i) => i.kind !== 'staff')).toBe(true);
    expect(r.items).toHaveLength(3);
  });

  it('staff: reads every page of the directory', async () => {
    flags({ acadConversationRecipients: 'on' });
    const { svc, identity } = build({ staffPages: [{ items: [staffRow(2, 'Ruth')], hasMore: true, lastEvaluatedKey: '1' }, { items: [staffRow(5, 'Ben')], hasMore: false }] });
    const r = await svc.recipients({ schoolId: SCHOOL, q: 'lee' }, context);
    expect(names(r)).toEqual(['Ben Lee', 'Ruth Lee']);
    expect(identity.getSchoolStaff).toHaveBeenCalledTimes(2);
  });

  it('a guardian: the teachers of each linked child today, per child, and the office only with the office inbox on', async () => {
    flags({ acadConversationRecipients: 'on' });
    const { svc, identity } = build({ party: `guardian:${G1}`, studentIds: [KID, KID2] });
    const r = await svc.recipients({ schoolId: SCHOOL }, context);
    expect(names(r)).toEqual(['Ben Lee / Ana Ortiz', 'Ben Lee / Leo Ortiz', 'Cara Lee / Leo Ortiz']);
    expect(r.items[1]).toEqual({ party: { kind: 'staff', id: sid(5) }, kind: 'staff', name: 'Ben Lee', role: 'teacher', about: { studentId: KID, name: 'Leo Ortiz' } });
    expect(identity.getStaffNames).toHaveBeenCalledTimes(1);
    expect(identity.getStaffNames.mock.calls[0][1]).toEqual([sid(5), sid(6), sid(8), sid(5)]);
    expect(identity.getStaffIfExists).not.toHaveBeenCalled();
    expect(identity.getSchoolStaff).not.toHaveBeenCalled();

    flags({ acadConversationRecipients: 'on', acadOfficeInbox: 'on' });
    const withOffice = await svc.recipients({ schoolId: SCHOOL }, context);
    expect(withOffice.items.filter((i) => i.kind === 'office')).toEqual([
      { party: { kind: 'office', id: SCHOOL }, kind: 'office', name: 'School office', about: { studentId: KID2, name: 'Ana Ortiz' } },
      { party: { kind: 'office', id: SCHOOL }, kind: 'office', name: 'School office', about: { studentId: KID, name: 'Leo Ortiz' } },
    ]);
  });

  it('a guardian: nobody for a child that does not list them; a names read that fails leaves the teachers out, marked partial', async () => {
    flags({ acadConversationRecipients: 'on', acadOfficeInbox: 'on' });
    const notListed = build({ party: `guardian:${G2}`, studentIds: [KID2] });
    expect((await notListed.svc.recipients({ schoolId: SCHOOL }, context)).items).toEqual([]);
    expect(notListed.identity.getStaffNames).not.toHaveBeenCalled();
    const failing = build({ party: `guardian:${G1}`, studentIds: [KID] });
    failing.identity.getStaffNames.mockRejectedValue(new Error('disabled'));
    const r = await failing.svc.recipients({ schoolId: SCHOOL }, context);
    expect(names(r)).toEqual(['School office / Leo Ortiz']);
    expect(r.partial).toBe(true);
  });

  it('a guardian is offered the teachers only when their own entry allows it; the office stays', async () => {
    flags({ acadConversationRecipients: 'on', acadOfficeInbox: 'on' });
    const { svc, childTeachers } = build({ party: `guardian:${G1}`, studentIds: [KID, KID2], restricted: [G1] });
    expect(names(await svc.recipients({ schoolId: SCHOOL }, context))).toEqual(['School office / Ana Ortiz', 'School office / Leo Ortiz']);
    expect(childTeachers.teachingStaffIds).not.toHaveBeenCalled();
  });

  it('a student: only their own teachers today, never the office', async () => {
    flags({ acadConversationRecipients: 'on', acadOfficeInbox: 'on' });
    const { svc } = build({ party: `student:${KID}`, studentIds: [KID] });
    const r = await svc.recipients({ schoolId: SCHOOL }, context);
    expect(names(r)).toEqual(['Ben Lee / Leo Ortiz', 'Cara Lee / Leo Ortiz']);
  });

  it('a student is offered the office only with its own switch and the office inbox on', async () => {
    flags({ acadConversationRecipients: 'on', acadStudentOfficeMessages: 'on' });
    const { svc } = build({ party: `student:${KID}`, studentIds: [KID] });
    expect(names(await svc.recipients({ schoolId: SCHOOL }, context))).toEqual(['Ben Lee / Leo Ortiz', 'Cara Lee / Leo Ortiz']);
    flags({ acadConversationRecipients: 'on', acadStudentOfficeMessages: 'on', acadOfficeInbox: 'on' });
    expect(names(await svc.recipients({ schoolId: SCHOOL }, context))).toEqual(['Ben Lee / Leo Ortiz', 'Cara Lee / Leo Ortiz', 'School office / Leo Ortiz']);
  });

  it('searches by the start of any word of the name, case ignored', async () => {
    flags({ acadConversationRecipients: 'on' });
    const { svc } = build();
    expect(names(await svc.recipients({ schoolId: SCHOOL, q: 'ma' }, context))).toEqual(['Maya Ortiz / Leo Ortiz']);
    expect(names(await svc.recipients({ schoolId: SCHOOL, q: 'ORT' }, context))).toHaveLength(3);
    expect(names(await svc.recipients({ schoolId: SCHOOL, q: 'uth' }, context))).toEqual([]);
  });

  it('pages in name order with a cursor, and refuses a bad cursor', async () => {
    flags({ acadConversationRecipients: 'on' });
    const { svc } = build();
    const first = await svc.recipients({ schoolId: SCHOOL, limit: 2 }, context);
    expect(names(first)).toEqual(['Dan Ortiz / Leo Ortiz', 'Leo Ortiz / Leo Ortiz']);
    const second = await svc.recipients({ schoolId: SCHOOL, limit: 2, cursor: first.cursor }, context);
    expect(names(second)).toEqual(['Maya Ortiz / Leo Ortiz', 'Ruth Lee']);
    const last = await svc.recipients({ schoolId: SCHOOL, limit: 2, cursor: second.cursor }, context);
    expect(names(last)).toEqual(['Wes Lee']);
    expect(last.cursor).toBeUndefined();
    await expect(svc.recipients({ schoolId: SCHOOL, cursor: 'nope' }, context)).rejects.toBeInstanceOf(BadRequestException);
  });
});
