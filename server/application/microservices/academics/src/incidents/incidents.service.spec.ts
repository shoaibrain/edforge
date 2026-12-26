import { Logger } from '@nestjs/common';
import { ZodValidationPipe } from 'nestjs-zod';
import { PERMISSION_KEY } from '@app/auth';
import { IncidentsController } from './incidents.controller';
import { IncidentsService } from './incidents.service';
import { IncidentKeys, type IncidentRow } from './incident-rules';
import { UpdateIncidentDto } from './incident.dto';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const ASHA = '33333333-3333-4333-8333-333333333333';
const BLAKE = '44444444-4444-4444-8444-444444444444';
const CARO = '55555555-5555-4555-8555-555555555555';
const SEEDED = '66666666-6666-4666-8666-666666666666';
const OTHERS = '77777777-7777-4777-8777-777777777777';

const SUMMARY = 'Pushed a classmate near the library steps';
const LOCATION = 'Library steps';
const MESSAGE_A = 'Today Asha was in a scuffle at break and is fine';
const MESSAGE_B = 'Today Blake was in a scuffle at break';
const NOTE = 'Spoke with both children after lunch';
const ACTION = 'Both children met the counselor';
const REASON = 'The time was wrong in the first note';
const WHAT_DONE = 'Ice pack and a quiet sit in the office';
const HOW_NOW = 'Back in class and smiling by lunch';
const FREE_TEXT = [SUMMARY, LOCATION, MESSAGE_A, MESSAGE_B, NOTE, ACTION, REASON, WHAT_DONE, HOW_NOW, 'Asha', 'Blake', 'Caro', 'Rivera', 'Okafor', 'Morgan', 'Dana'];
const CONTACT = ['guardian-a@example.com', '+15550100', 'guardian-b@example.com', '+15550111'];

const ctx = (role: string, userId = `${role.toLowerCase()}-1`): RequestContext =>
  ({ tenantId: TENANT, userId, role: role === 'TenantAdmin' ? 'TenantAdmin' : 'User', jwtToken: 't', email: 'x@example.com' } as RequestContext);

const scopes: Record<string, DataScope> = {
  TenantAdmin: { type: 'school', schoolId: SCHOOL, role: 'TenantAdmin' },
  Principal: { type: 'school', schoolId: SCHOOL, role: 'Principal' },
  VicePrincipal: { type: 'school', schoolId: SCHOOL, role: 'VicePrincipal' },
  Counselor: { type: 'school', schoolId: SCHOOL, role: 'Counselor' },
  Nurse: { type: 'school', schoolId: SCHOOL, role: 'Nurse' },
  Staff: { type: 'school', schoolId: SCHOOL, role: 'Staff' },
  Accountant: { type: 'school', schoolId: SCHOOL, role: 'Accountant' },
  Teacher: { type: 'section', schoolId: SCHOOL, sectionIds: [], studentIds: [], role: 'Teacher', staffId: 'staff-t' },
  Parent: { type: 'student', schoolId: SCHOOL, studentIds: [ASHA], role: 'Parent' },
  Student: { type: 'student', schoolId: SCHOOL, studentIds: [ASHA], role: 'Student' },
};
const ROLE_BY_PREFIX: Record<string, string> = {
  tenantadmin: 'TenantAdmin', principal: 'Principal', viceprincipal: 'VicePrincipal', counselor: 'Counselor', nurse: 'Nurse', staff: 'Staff',
  accountant: 'Accountant', teacher: 'Teacher', parent: 'Parent', student: 'Student', warden: 'Staff', acctwarden: 'Accountant',
};

function student(id: string, first: string, last: string, guardians: unknown[], over: Record<string, unknown> = {}) {
  return { tenantId: TENANT, entityKey: `STUDENT#${id}`, studentId: id, firstName: first, lastName: last, primarySchoolId: SCHOOL, status: 'active', guardians, ...over };
}

function seededIncident(over: Partial<IncidentRow> = {}): IncidentRow {
  return {
    tenantId: TENANT, entityKey: IncidentKeys.incident(SCHOOL, SEEDED), entityType: 'DISCIPLINE_INCIDENT',
    gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`, gsi1sk: IncidentKeys.sort('2026-12-20T09:00:00.000Z', SEEDED),
    incidentId: SEEDED, schoolId: SCHOOL, kind: 'discipline', status: 'open', occurredAt: '2026-12-20T09:00:00.000Z',
    location: LOCATION, summary: SUMMARY, studentIds: [ASHA, BLAKE],
    reportedBy: { userId: 'teacher-1', staffId: 'staff-t', name: 'Pat Reporter' }, reportedAt: '2026-12-20T09:10:00.000Z',
    notes: [], familyNotices: {}, isActive: true,
    createdAt: '2026-12-20T09:10:00.000Z', createdBy: 'teacher-1', updatedAt: '2026-12-20T09:10:00.000Z', updatedBy: 'teacher-1', version: 1,
    ...over,
  };
}

function setup(opts: { studentsOver?: Record<string, Record<string, unknown>>; linkFor?: string[] } = {}) {
  const store = new Map<string, Record<string, unknown>>();
  const put = (row: Record<string, unknown>) => store.set(row.entityKey as string, row);
  put(student(ASHA, 'Asha', 'Rivera', [
    { guardianId: 'g-a', userId: 'parent-1', firstName: 'Morgan', lastName: 'Rivera', relationship: 'mother', email: CONTACT[0], phone: CONTACT[1] },
    { guardianId: 'g-r', userId: 'parent-restricted', firstName: 'Jo', lastName: 'Rivera', relationship: 'father', contactRestricted: true },
    { guardianId: 'g-n', firstName: 'Kim', lastName: 'Rivera', relationship: 'grandmother' },
  ], opts.studentsOver?.[ASHA]));
  put(student(BLAKE, 'Blake', 'Okafor', [{ guardianId: 'g-b', userId: 'parent-2', firstName: 'Dana', lastName: 'Okafor', email: CONTACT[2], phone: CONTACT[3] }], opts.studentsOver?.[BLAKE]));
  put(student(CARO, 'Caro', 'Rivera', [{ guardianId: 'g-c', userId: 'parent-ended' }], opts.studentsOver?.[CARO]));
  for (const [userId, studentId] of [['parent-1', ASHA], ['parent-2', BLAKE], ['parent-restricted', ASHA]]) {
    if (!opts.linkFor || opts.linkFor.includes(userId)) put({ tenantId: TENANT, entityKey: `GUARDIAN_LINK#${userId}#${studentId}`, studentId });
  }
  put({ tenantId: TENANT, entityKey: `RESIDENCY#${SCHOOL}#r1`, entityType: 'RESIDENCY', status: 'active', residenceId: 'res-1', studentId: BLAKE });
  put({ tenantId: TENANT, entityKey: `RESIDENCY#${SCHOOL}#r2`, entityType: 'RESIDENCY', status: 'ended', residenceId: 'res-1', studentId: CARO });
  put(seededIncident() as unknown as Record<string, unknown>);
  for (const id of [ASHA, BLAKE]) put({ tenantId: TENANT, entityKey: IncidentKeys.student(SCHOOL, id, SEEDED), incidentId: SEEDED, studentId: id });
  put(seededIncident({
    entityKey: IncidentKeys.incident(SCHOOL, OTHERS), incidentId: OTHERS, studentIds: [CARO], entityType: 'CARE_INCIDENT', kind: 'care',
    gsi1sk: IncidentKeys.sort('2026-12-19T09:00:00.000Z', OTHERS), occurredAt: '2026-12-19T09:00:00.000Z',
    reportedBy: { userId: 'nurse-1', staffId: 'staff-n', name: 'Sam Nurse' },
  }) as unknown as Record<string, unknown>);
  put({ tenantId: TENANT, entityKey: IncidentKeys.student(SCHOOL, CARO, OTHERS), incidentId: OTHERS, studentId: CARO });

  const incidents = () => [...store.values()].filter((r) => r.entityType === 'DISCIPLINE_INCIDENT' || r.entityType === 'CARE_INCIDENT')
    .sort((a, b) => String(b.gsi1sk).localeCompare(String(a.gsi1sk)));
  const send = jest.fn().mockImplementation(async () => ({ Items: incidents() }));
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({ send }),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) => (store.has(key) ? structuredClone(store.get(key)) : null)),
    query: jest.fn().mockImplementation(async (_c: unknown, _t: string, prefix: string) => ({ items: [...store.values()].filter((r) => (r.entityKey as string).startsWith(prefix)).map((r) => structuredClone(r)) })),
    batchGetItems: jest.fn().mockImplementation(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => store.get(k.entityKey)).filter(Boolean).map((r) => structuredClone(r))),
  };
  const dataScope = {
    resolveScope: jest.fn().mockImplementation(async (_u: string, _s: string, c: RequestContext) => scopes[c.role === 'TenantAdmin' ? 'TenantAdmin' : ROLE_BY_PREFIX[c.userId.split('-')[0]]]),
  };
  const identity = {
    getOwnStaffId: jest.fn().mockResolvedValue({ staffId: 'staff-x', failed: false }),
    getStaffIfExists: jest.fn().mockResolvedValue({ firstName: 'Lee', lastSurname: 'Writer' }),
  };
  const wardens = { wardenOf: jest.fn().mockImplementation(async (c: RequestContext) => new Set(/warden/.test(c.userId) ? ['res-1'] : [])) };
  const audit = {
    commit: jest.fn().mockImplementation(async (_c: unknown, _x: unknown, items: Array<{ Put?: { Item: Record<string, unknown> }; Delete?: { Key: { entityKey: string } }; Update?: StoredUpdate }>) => {
      for (const i of items) {
        if (i.Put) put(structuredClone(i.Put.Item));
        if (i.Delete) store.delete(i.Delete.Key.entityKey);
        if (i.Update) applyUpdate(store, i.Update);
      }
      return 'committed';
    }),
  };
  const systemMessages = { send: jest.fn().mockResolvedValue({ status: 'queued', sendId: 'x', recipients: 1 }) };
  const service = new IncidentsService(dynamoDb as never, dataScope as never, identity as never, wardens as never, audit as never, systemMessages as never);
  return { service, store, audit, systemMessages, dataScope, put };
}


type StoredUpdate = { Key: { entityKey: string }; UpdateExpression: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues: Record<string, unknown> };

/** Applies the few update shapes the service writes, so a later read sees them. */
function applyUpdate(store: Map<string, Record<string, unknown>>, u: StoredUpdate): void {
  const row = store.get(u.Key.entityKey) as Record<string, any> | undefined;
  if (!row) return;
  const v = u.ExpressionAttributeValues;
  const sid = u.ExpressionAttributeNames?.['#sid'];
  if (u.UpdateExpression.includes('list_append(notes')) row.notes = [...row.notes, ...(v[':note'] as unknown[])];
  if (u.UpdateExpression.includes('#status = :closed')) Object.assign(row, { status: 'closed', actionTaken: v[':action'], closedBy: v[':closer'], closedAt: v[':now'] });
  if (u.UpdateExpression.includes('familyNotices.#sid = :notice') && sid) row.familyNotices = { ...row.familyNotices, [sid]: v[':notice'] };
  if (u.UpdateExpression.includes('familyNotices.#sid.acknowledgedAt') && sid) Object.assign(row.familyNotices[sid], { acknowledgedAt: v[':at'], acknowledgedBy: v[':who'] });
  if (u.UpdateExpression.startsWith('SET acknowledgedAt')) Object.assign(row, { acknowledgedAt: v[':at'], acknowledgedBy: v[':by'] });
  if (u.UpdateExpression.includes('#version + :one')) row.version += 1;
}

const on = (...ids: string[]) => ids.map((studentId) => ({ studentId }));
const report = { schoolId: SCHOOL, kind: 'discipline' as const, occurredAt: '2026-12-22T10:00:00Z', location: LOCATION, summary: SUMMARY, students: on(ASHA, BLAKE) };

describe('IncidentsService (#2419)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadIncidents: 'on' } });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.restoreAllMocks();
  });

  describe('switch', () => {
    it('answers 404 INCIDENTS_DISABLED on every route while acadIncidents is off', async () => {
      delete process.env.CORE_FLAGS_JSON;
      const { service, audit } = setup();
      const off = { response: { code: 'INCIDENTS_DISABLED' } };
      await expect(service.create(report, ctx('Principal'))).rejects.toMatchObject(off);
      await expect(service.list({ schoolId: SCHOOL }, ctx('Principal'))).rejects.toMatchObject(off);
      await expect(service.get(SCHOOL, SEEDED, ctx('Principal'))).rejects.toMatchObject(off);
      await expect(service.close(SEEDED, { schoolId: SCHOOL, actionTaken: ACTION }, ctx('Principal'))).rejects.toMatchObject(off);
      await expect(service.familyList(ASHA, ctx('Parent'))).rejects.toMatchObject(off);
      await expect(service.acknowledge(SEEDED, ASHA, ctx('Parent'))).rejects.toMatchObject(off);
      expect(audit.commit).not.toHaveBeenCalled();
    });
  });

  describe('leaders and the counselor read all at their school, close and tell the family', () => {
    it.each(['TenantAdmin', 'Principal', 'VicePrincipal', 'Counselor'])('%s', async (role) => {
      const { service, audit } = setup();
      const list = await service.list({ schoolId: SCHOOL }, ctx(role));
      expect(list.items.map((i) => i.incidentId)).toEqual([SEEDED, OTHERS]);
      const one = await service.get(SCHOOL, OTHERS, ctx(role));
      expect(one).toMatchObject({ summary: SUMMARY, canClose: true, canTellFamily: true, canEdit: false });
      const told = await service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: ASHA, message: MESSAGE_A }, ctx(role));
      expect(told).toMatchObject({ alreadyTold: false, incident: { familyToldCount: 1 } });
      const shut = await service.close(SEEDED, { schoolId: SCHOOL, actionTaken: ACTION }, ctx(role));
      expect(shut).toMatchObject({ status: 'closed', actionTaken: ACTION, closedBy: { name: 'Lee Writer' } });
      expect(audit.commit.mock.calls.map((c) => c[3][0].action)).toEqual(['INCIDENT_FAMILY_TOLD', 'INCIDENT_CLOSED']);
      await expect(service.update(SEEDED, { schoolId: SCHOOL, summary: 'x' }, ctx(role))).rejects.toMatchObject({ response: { code: expect.stringMatching(/INCIDENT_CLOSED|INCIDENT_EDIT_NOT_ALLOWED/) } });
    });
  });

  describe('teacher, office staff and nurse see only what they reported', () => {
    it.each(['Teacher', 'Staff', 'Nurse'])('%s reports, reads and edits their own and nothing else', async (role) => {
      const { service } = setup();
      const mine = await service.create(report, ctx(role));
      expect(mine).toMatchObject({ status: 'open', studentCount: 2, canEdit: true, canClose: false, canTellFamily: false, reportedBy: { staffId: role === 'Teacher' ? 'staff-t' : 'staff-x', name: 'Lee Writer' } });
      const list = await service.list({ schoolId: SCHOOL }, ctx(role));
      const own = role === 'Teacher' ? [mine.incidentId, SEEDED] : role === 'Nurse' ? [mine.incidentId, OTHERS] : [mine.incidentId];
      expect(list.items.map((i) => i.incidentId)).toEqual(own);
      const edited = await service.update(mine.incidentId, { schoolId: SCHOOL, summary: 'Corrected wording' }, ctx(role));
      expect(edited.summary).toBe('Corrected wording');
      const notMine = role === 'Nurse' ? SEEDED : OTHERS;
      await expect(service.get(SCHOOL, notMine, ctx(role))).rejects.toMatchObject({ response: { code: 'INCIDENT_NOT_FOUND' } });
      await expect(service.update(notMine, { schoolId: SCHOOL, summary: 'x' }, ctx(role))).rejects.toMatchObject({ response: { code: 'INCIDENT_NOT_FOUND' } });
      await expect(service.close(mine.incidentId, { schoolId: SCHOOL, actionTaken: ACTION }, ctx(role))).rejects.toMatchObject({ response: { code: 'INCIDENT_CLOSE_NOT_ALLOWED' } });
      await expect(service.tellFamily(mine.incidentId, { schoolId: SCHOOL, studentId: ASHA, message: MESSAGE_A }, ctx(role))).rejects.toMatchObject({ response: { code: 'INCIDENT_TELL_FAMILY_NOT_ALLOWED' } });
    });

    it('a student filter still shows a teacher only their own reports', async () => {
      const { service } = setup();
      const list = await service.list({ schoolId: SCHOOL, studentId: CARO }, ctx('Staff'));
      expect(list.items).toEqual([]);
      const teacher = await service.list({ schoolId: SCHOOL, studentId: ASHA }, ctx('Teacher'));
      expect(teacher.items.map((i) => i.incidentId)).toEqual([SEEDED]);
    });
  });

  describe('a warden (staff with a residence assignment) reads incidents of students in their own residences', () => {
    it('sees the resident\'s incident, adds what we did, never closes', async () => {
      const { service } = setup();
      const warden = ctx('Staff', 'warden-1');
      const list = await service.list({ schoolId: SCHOOL }, warden);
      expect(list.items.map((i) => i.incidentId)).toEqual([SEEDED]);
      const noted = await service.addNote(SEEDED, { schoolId: SCHOOL, text: NOTE }, warden);
      expect(noted.notes).toEqual([expect.objectContaining({ text: NOTE, reason: null, afterClose: false })]);
      await expect(service.get(SCHOOL, OTHERS, warden)).rejects.toMatchObject({ response: { code: 'INCIDENT_NOT_FOUND' } });
      await expect(service.create({ ...report, students: on(BLAKE) }, warden)).resolves.toMatchObject({ studentCount: 1 });
      await expect(service.close(SEEDED, { schoolId: SCHOOL, actionTaken: ACTION }, warden)).rejects.toMatchObject({ response: { code: 'INCIDENT_CLOSE_NOT_ALLOWED' } });
    });

    it('an Accountant who keeps a residence reads its residents\' incidents and reports only for them', async () => {
      const { service } = setup();
      const warden = ctx('Accountant', 'acctwarden-1');
      const list = await service.list({ schoolId: SCHOOL }, warden);
      expect(list.items.map((i) => i.incidentId)).toEqual([SEEDED]);
      await expect(service.addNote(SEEDED, { schoolId: SCHOOL, text: NOTE }, warden)).resolves.toMatchObject({ notes: [expect.objectContaining({ text: NOTE })] });
      await expect(service.get(SCHOOL, OTHERS, warden)).rejects.toMatchObject({ response: { code: 'INCIDENT_NOT_FOUND' } });
      await expect(service.create({ ...report, students: on(ASHA) }, warden)).rejects.toMatchObject({ response: { code: 'INCIDENT_STUDENT_NOT_IN_RESIDENCE' } });
      await expect(service.create({ ...report, students: on(BLAKE) }, warden)).resolves.toMatchObject({ studentCount: 1 });
      await expect(service.close(SEEDED, { schoolId: SCHOOL, actionTaken: ACTION }, warden)).rejects.toMatchObject({ response: { code: 'INCIDENT_CLOSE_NOT_ALLOWED' } });
    });
  });

  describe('a warden has nothing on a student of another residence', () => {
    it('cannot read or note a student staying in residence B', async () => {
      const { service, put, audit } = setup();
      put({ tenantId: TENANT, entityKey: `RESIDENCY#${SCHOOL}#r3`, entityType: 'RESIDENCY', status: 'active', residenceId: 'res-2', studentId: CARO });
      const warden = ctx('Staff', 'warden-1');
      const unseen = { response: { code: 'INCIDENT_NOT_FOUND' } };
      await expect(service.get(SCHOOL, OTHERS, warden)).rejects.toMatchObject(unseen);
      await expect(service.addNote(OTHERS, { schoolId: SCHOOL, text: NOTE }, warden)).rejects.toMatchObject(unseen);
      await expect(service.create({ ...report, students: on(CARO) }, ctx('Accountant', 'acctwarden-1'))).rejects.toMatchObject({ response: { code: 'INCIDENT_STUDENT_NOT_IN_RESIDENCE' } });
      expect(audit.commit).not.toHaveBeenCalled();
    });
  });

  describe('roles with no incidents', () => {
    it('refuses an accountant who keeps no residence', async () => {
      const { service } = setup();
      await expect(service.list({ schoolId: SCHOOL }, ctx('Accountant'))).rejects.toMatchObject({ response: { code: 'INCIDENTS_NOT_ALLOWED' } });
      await expect(service.create(report, ctx('Accountant'))).rejects.toMatchObject({ response: { code: 'INCIDENTS_NOT_ALLOWED' } });
      await expect(service.get(SCHOOL, SEEDED, ctx('Accountant'))).rejects.toMatchObject({ response: { code: 'INCIDENTS_NOT_ALLOWED' } });
    });

    it.each(['Parent', 'Student'])('refuses a %s on every staff route', async (role) => {
      const { service, audit } = setup();
      const refused = { response: { code: 'INCIDENTS_STAFF_ONLY' } };
      await expect(service.list({ schoolId: SCHOOL, studentId: ASHA }, ctx(role))).rejects.toMatchObject(refused);
      await expect(service.get(SCHOOL, SEEDED, ctx(role))).rejects.toMatchObject(refused);
      await expect(service.create(report, ctx(role))).rejects.toMatchObject(refused);
      await expect(service.addNote(SEEDED, { schoolId: SCHOOL, text: NOTE }, ctx(role))).rejects.toMatchObject(refused);
      expect(audit.commit).not.toHaveBeenCalled();
    });

    it('gives a student nothing on the family routes either', async () => {
      const { service } = setup();
      await expect(service.familyList(ASHA, ctx('Student'))).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
    });
  });

  describe('the family', () => {
    async function toldBoth() {
      const s = setup();
      await s.service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: ASHA, message: MESSAGE_A }, ctx('Principal'));
      await s.service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: BLAKE, message: MESSAGE_B }, ctx('Principal'));
      return s;
    }

    it('sees only its own child in a two-child incident, never the other child', async () => {
      const { service } = await toldBoth();
      const mine = await service.familyList(ASHA, ctx('Parent', 'parent-1'));
      expect(mine.items).toEqual([{ incidentId: SEEDED, studentId: ASHA, kind: 'discipline', occurredAt: '2026-12-20T09:00:00.000Z', message: MESSAGE_A, toldAt: expect.any(String), acknowledgedAt: null }]);
      const body = JSON.stringify(mine);
      for (const other of [BLAKE, 'Blake', 'Okafor', MESSAGE_B, SUMMARY, LOCATION]) expect(body).not.toContain(other);
      await expect(service.familyList(BLAKE, ctx('Parent', 'parent-1'))).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
      await expect(service.acknowledge(SEEDED, BLAKE, ctx('Parent', 'parent-1'))).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
    });

    it('never lists a notice for another child, even one stored under its own child\'s keys', async () => {
      const { service, store, put } = await toldBoth();
      const other = store.get(IncidentKeys.notice(SCHOOL, BLAKE, SEEDED)) as Record<string, unknown>;
      put({ ...other, entityKey: IncidentKeys.notice(SCHOOL, ASHA, OTHERS) });
      const mine = await service.familyList(ASHA, ctx('Parent', 'parent-1'));
      expect(mine.items.map((i) => [i.studentId, i.message])).toEqual([[ASHA, MESSAGE_A]]);
    });

    it('sees nothing the school did not tell it', async () => {
      const { service } = setup();
      await expect(service.familyList(ASHA, ctx('Parent', 'parent-1'))).resolves.toEqual({ items: [] });
      await expect(service.acknowledge(SEEDED, ASHA, ctx('Parent', 'parent-1'))).rejects.toMatchObject({ response: { code: 'INCIDENT_NOT_FOUND' } });
    });

    it('keeps the message as sent after a later edit', async () => {
      const { service } = await toldBoth();
      await service.update(SEEDED, { schoolId: SCHOOL, summary: 'A later internal rewording', location: 'Hall' }, ctx('Teacher'));
      const mine = await service.familyList(ASHA, ctx('Parent', 'parent-1'));
      expect(mine.items[0].message).toBe(MESSAGE_A);
      expect(JSON.stringify(mine)).not.toContain('later internal');
    });

    it('acknowledges once, through the audit', async () => {
      const { service, audit } = await toldBoth();
      const read = await service.acknowledge(SEEDED, ASHA, ctx('Parent', 'parent-1'));
      expect(read.acknowledgedAt).toEqual(expect.any(String));
      const staffView = await service.get(SCHOOL, SEEDED, ctx('Principal'));
      expect(staffView.familyNotices).toEqual([
        expect.objectContaining({ studentId: ASHA, acknowledgedAt: read.acknowledgedAt, acknowledgedBy: { name: 'Morgan Rivera', relation: 'mother' } }),
        expect.objectContaining({ studentId: BLAKE, acknowledgedAt: null, acknowledgedBy: null }),
      ]);
      expect(JSON.stringify(staffView)).not.toContain(CONTACT[0]);
      const [, , items, events] = audit.commit.mock.calls[2];
      expect(events[0]).toMatchObject({ action: 'INCIDENT_FAMILY_ACKNOWLEDGED', after: { kind: 'discipline', studentId: ASHA } });
      expect(items[0].Update.ConditionExpression).toContain('attribute_not_exists(acknowledgedAt)');
    });

    it('gives a restricted guardian and an ended link nothing', async () => {
      const { service } = await toldBoth();
      await expect(service.familyList(ASHA, ctx('Parent', 'parent-restricted'))).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
      await expect(service.familyList(CARO, ctx('Parent', 'parent-ended'))).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
      const ended = setup({ linkFor: ['parent-2'] });
      await ended.service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: ASHA, message: MESSAGE_A }, ctx('Principal'));
      await expect(ended.service.familyList(ASHA, ctx('Parent', 'parent-1'))).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
    });

    it('tells one family once, with a neutral preview to unrestricted guardians and no SMS', async () => {
      const { service, systemMessages } = setup();
      await service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: ASHA, message: MESSAGE_A }, ctx('Counselor'));
      const [, msg] = systemMessages.send.mock.calls[0];
      expect(msg).toMatchObject({ studentId: ASHA, recipients: ['guardian:parent-1'], title: 'A note from school about Asha', channels: ['in_app', 'push'] });
      expect(JSON.stringify(msg)).not.toContain(MESSAGE_A);
      expect(JSON.stringify(msg)).not.toContain('Blake');
      await expect(service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: CARO, message: MESSAGE_A }, ctx('Counselor'))).rejects.toMatchObject({ response: { code: 'INCIDENT_STUDENT_NOT_ON_INCIDENT' } });
    });

    it('answers a second tell-family for a family already told with the first notice, and sends nothing again', async () => {
      const { service, systemMessages, audit, store } = setup();
      const first = await service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: ASHA, message: MESSAGE_A }, ctx('Counselor'));
      const again = await service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: ASHA, message: 'A different second message' }, ctx('Principal'));
      expect(again.alreadyTold).toBe(true);
      expect(again.incident.familyNotices).toEqual(first.incident.familyNotices);
      expect(again.incident.familyToldCount).toBe(1);
      expect(systemMessages.send).toHaveBeenCalledTimes(1);
      expect(audit.commit).toHaveBeenCalledTimes(1);
      expect((store.get(IncidentKeys.notice(SCHOOL, ASHA, SEEDED)) as { message: string }).message).toBe(MESSAGE_A);
    });

    it('answers a racing second tell-family with the first notice instead of a conflict', async () => {
      const { service, systemMessages, audit } = setup();
      await service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: ASHA, message: MESSAGE_A }, ctx('Counselor'));
      const stale = seededIncident();
      const { dynamoDb } = service as unknown as { dynamoDb: { getItem: jest.Mock } };
      dynamoDb.getItem.mockImplementationOnce(async () => structuredClone(stale));
      audit.commit.mockRejectedValueOnce(Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' }));
      const again = await service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: ASHA, message: MESSAGE_A }, ctx('Principal'));
      expect(again.alreadyTold).toBe(true);
      expect(systemMessages.send).toHaveBeenCalledTimes(1);
      await expect(service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: CARO, message: MESSAGE_A }, ctx('Counselor'))).rejects.toMatchObject({ response: { code: 'INCIDENT_STUDENT_NOT_ON_INCIDENT' } });
    });
  });

  describe('after close', () => {
    it('refuses edits and takes a correction only with a reason, flagged afterClose', async () => {
      const { service, put, audit } = setup();
      put(seededIncident({ status: 'closed', actionTaken: ACTION, closedAt: '2026-12-21T00:00:00.000Z' }) as unknown as Record<string, unknown>);
      await expect(service.update(SEEDED, { schoolId: SCHOOL, summary: 'x' }, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'INCIDENT_CLOSED' } });
      await expect(service.close(SEEDED, { schoolId: SCHOOL, actionTaken: ACTION }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'INCIDENT_CLOSED' } });
      await expect(service.addNote(SEEDED, { schoolId: SCHOOL, text: NOTE }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'INCIDENT_CORRECTION_REASON_REQUIRED' } });
      const fixed = await service.addNote(SEEDED, { schoolId: SCHOOL, text: NOTE, reason: REASON }, ctx('Principal'));
      expect(fixed.notes).toEqual([expect.objectContaining({ text: NOTE, reason: REASON, afterClose: true })]);
      expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'INCIDENT_CORRECTED', after: { afterClose: true } });
    });
  });

  describe('when every student has left', () => {
    it('keeps the record read-only for the Principal alone', async () => {
      const gone = { status: 'withdrawn' };
      const { service } = setup({ studentsOver: { [ASHA]: gone, [BLAKE]: gone } });
      await expect(service.get(SCHOOL, SEEDED, ctx('Principal'))).resolves.toMatchObject({ canEdit: false, canClose: false, canTellFamily: false });
      await expect(service.get(SCHOOL, SEEDED, ctx('VicePrincipal'))).rejects.toMatchObject({ response: { code: 'INCIDENT_NOT_FOUND' } });
      await expect(service.get(SCHOOL, SEEDED, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'INCIDENT_NOT_FOUND' } });
      await expect(service.close(SEEDED, { schoolId: SCHOOL, actionTaken: ACTION }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'INCIDENT_READ_ONLY' } });
      await expect(service.create({ ...report, students: on(ASHA) }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'INCIDENT_STUDENT_NOT_AT_SCHOOL' } });
    });
  });

  describe('scope', () => {
    it('resolves the caller\'s scope at the school before every staff read, and at the child\'s own school for a family', async () => {
      const { service, dataScope } = await (async () => {
        const s = setup();
        await s.service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: ASHA, message: MESSAGE_A }, ctx('Principal'));
        return s;
      })();
      dataScope.resolveScope.mockClear();
      await service.list({ schoolId: SCHOOL }, ctx('Principal'));
      await service.get(SCHOOL, SEEDED, ctx('Principal'));
      await service.familyList(ASHA, ctx('Parent', 'parent-1'));
      expect(dataScope.resolveScope.mock.calls.map((c) => c[1])).toEqual([SCHOOL, SCHOOL, SCHOOL]);
    });

    it('refuses an incident in the future and a student of another school', async () => {
      const { service } = setup({ studentsOver: { [CARO]: { primarySchoolId: 'another-school' } } });
      await expect(service.create({ ...report, occurredAt: '2999-01-01T00:00:00Z' }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'INCIDENT_IN_FUTURE' } });
      await expect(service.create({ ...report, students: on(CARO) }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'INCIDENT_STUDENT_NOT_AT_SCHOOL' } });
    });
  });

  describe('the three lines of text', () => {
    it('takes what was done and how they are now on report, and lets the reporter set them later while open', async () => {
      const { service, put } = setup();
      const made = await service.create({ ...report, whatWasDone: WHAT_DONE }, ctx('Nurse'));
      expect(made).toMatchObject({ summary: SUMMARY, whatWasDone: WHAT_DONE, howTheyAreNow: null });
      const later = await service.update(made.incidentId, { schoolId: SCHOOL, howTheyAreNow: HOW_NOW }, ctx('Nurse'));
      expect(later).toMatchObject({ whatWasDone: WHAT_DONE, howTheyAreNow: HOW_NOW });
      await expect(service.update(made.incidentId, { schoolId: SCHOOL, howTheyAreNow: HOW_NOW }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'INCIDENT_EDIT_NOT_ALLOWED' } });
      put(seededIncident({ status: 'closed', closedAt: '2026-12-21T00:00:00.000Z' }) as unknown as Record<string, unknown>);
      await expect(service.update(SEEDED, { schoolId: SCHOOL, howTheyAreNow: HOW_NOW }, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'INCIDENT_CLOSED' } });
    });

    it('draws the list without opening each incident, and lists only what the caller may read', async () => {
      const { service } = setup();
      await service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: ASHA, message: MESSAGE_A }, ctx('Principal'));
      const list = await service.list({ schoolId: SCHOOL }, ctx('Principal'));
      expect(list.items[0]).toMatchObject({
        incidentId: SEEDED, summary: SUMMARY, location: LOCATION, whatWasDone: null, howTheyAreNow: null,
        familyNotices: [{ studentId: ASHA, toldAt: expect.any(String), toldBy: { name: 'Lee Writer' }, acknowledgedAt: null, acknowledgedBy: null }],
      });
      expect(list.items[0]).not.toHaveProperty('familyRecipients');
      expect(list.items[0]).not.toHaveProperty('notes');
      const nurse = await service.list({ schoolId: SCHOOL }, ctx('Nurse'));
      expect(nurse.items.map((i) => i.incidentId)).toEqual([OTHERS]);
    });
  });

  describe('clearing a line of text', () => {
    const body = (patch: Record<string, unknown>) =>
      new ZodValidationPipe().transform({ schoolId: SCHOOL, ...patch }, { type: 'body', metatype: UpdateIncidentDto }) as UpdateIncidentDto;
    const filled = () => seededIncident({ whatWasDone: WHAT_DONE, howTheyAreNow: HOW_NOW }) as unknown as Record<string, unknown>;

    it.each(['location', 'whatWasDone', 'howTheyAreNow'] as const)('lets the reporter clear %s, and audits the field name only', async (field) => {
      const { service, store, audit, put } = setup();
      put(filled());
      const cleared = await service.update(SEEDED, body({ [field]: null }), ctx('Teacher'));
      expect(cleared[field]).toBeNull();
      expect(cleared.summary).toBe(SUMMARY);
      expect(store.get(IncidentKeys.incident(SCHOOL, SEEDED))?.[field]).toBeNull();
      const event = audit.commit.mock.calls[0][3][0];
      expect(event).toMatchObject({ action: 'INCIDENT_EDITED', after: { fields: [field] } });
      for (const t of FREE_TEXT) expect(JSON.stringify(event)).not.toContain(t);
    });

    it('answers 400 to a null summary', () => {
      expect(() => body({ summary: null })).toThrow(expect.objectContaining({ status: 400 }));
    });

    it('still refuses anyone but the reporter, and a closed incident', async () => {
      const { service, put, audit } = setup();
      put(filled());
      await expect(service.update(SEEDED, body({ location: null }), ctx('Principal'))).rejects.toMatchObject({ response: { code: 'INCIDENT_EDIT_NOT_ALLOWED' } });
      put(seededIncident({ status: 'closed', closedAt: '2026-12-21T00:00:00.000Z' }) as unknown as Record<string, unknown>);
      await expect(service.update(SEEDED, body({ location: null }), ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'INCIDENT_CLOSED' } });
      expect(audit.commit).not.toHaveBeenCalled();
    });
  });

  describe('who a tell-family would reach', () => {
    it('lists per student the guardians with a live link and no restriction, by name and relation only', async () => {
      const { service } = setup();
      const one = await service.get(SCHOOL, SEEDED, ctx('Principal'));
      expect(one.canTellFamily).toBe(true);
      expect(one.familyRecipients).toEqual([
        { studentId: ASHA, recipients: [{ name: 'Morgan Rivera', relation: 'mother' }] },
        { studentId: BLAKE, recipients: [{ name: 'Dana Okafor', relation: null }] },
      ]);
      const body = JSON.stringify(one);
      for (const c of CONTACT) expect(body).not.toContain(c);
      expect(body).not.toContain('Jo Rivera');
      expect(body).not.toContain('Kim Rivera');
    });

    it('answers an empty list for a student nobody can be told about, and the send reaches nobody', async () => {
      const { service, systemMessages } = setup({ linkFor: ['parent-2'] });
      const one = await service.get(SCHOOL, SEEDED, ctx('Counselor'));
      expect(one.familyRecipients).toEqual([
        { studentId: ASHA, recipients: [] },
        { studentId: BLAKE, recipients: [{ name: 'Dana Okafor', relation: null }] },
      ]);
      await service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: ASHA, message: MESSAGE_A }, ctx('Counselor'));
      expect(systemMessages.send).not.toHaveBeenCalled();
    });

    it.each([['Teacher', undefined], ['Staff', 'warden-1'], ['Accountant', 'acctwarden-1']])('is [] when the caller (%s %s) cannot tell the family', async (role, userId) => {
      const { service } = setup();
      const one = await service.get(SCHOOL, SEEDED, ctx(role, userId));
      expect(one).toMatchObject({ canTellFamily: false, familyRecipients: [] });
    });
  });

  describe('a retried report', () => {
    it('answers the first incident for the same key, caller and school, and writes once', async () => {
      const { service, audit } = setup();
      const first = await service.create({ ...report, idempotencyKey: 'tap-twice-01' }, ctx('Teacher'));
      const again = await service.create({ ...report, summary: 'A second tap', idempotencyKey: 'tap-twice-01' }, ctx('Teacher'));
      expect(again.incidentId).toBe(first.incidentId);
      expect(again.summary).toBe(SUMMARY);
      expect(audit.commit).toHaveBeenCalledTimes(1);
      const other = await service.create({ ...report, idempotencyKey: 'tap-twice-01' }, ctx('Staff'));
      expect(other.incidentId).not.toBe(first.incidentId);
      const fresh = await service.create({ ...report, idempotencyKey: 'tap-twice-02' }, ctx('Teacher'));
      expect(fresh.incidentId).not.toBe(first.incidentId);
      const none = [await service.create(report, ctx('Teacher')), await service.create(report, ctx('Teacher'))];
      expect(none[0].incidentId).not.toBe(none[1].incidentId);
      expect(audit.commit).toHaveBeenCalledTimes(5);
    });

    it('answers the winner when two retries race on one key', async () => {
      const { service, audit, put } = setup();
      audit.commit.mockImplementationOnce(async (_c: unknown, _x: unknown, items: Array<{ Put?: { Item: Record<string, unknown> } }>) => {
        put(structuredClone(items[0].Put!.Item));
        throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
      });
      const made = await service.create({ ...report, idempotencyKey: 'race-key-01' }, ctx('Teacher'));
      expect(made).toMatchObject({ summary: SUMMARY, status: 'open' });
      audit.commit.mockRejectedValueOnce(Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' }));
      await expect(service.create(report, ctx('Teacher'))).rejects.toMatchObject({ name: 'TransactionCanceledException' });
    });
  });

  describe('routes', () => {
    const permission = (handler: keyof IncidentsController) => Reflect.getMetadata(PERMISSION_KEY, IncidentsController.prototype[handler]);
    it('gives the family routes no incidents permission (a family holds none) and every staff route one', () => {
      expect(permission('familyList')).toBeUndefined();
      expect(permission('acknowledge')).toBeUndefined();
      for (const h of ['create', 'list', 'get', 'update', 'addNote', 'close', 'tellFamily'] as const) {
        expect(permission(h)).toMatchObject({ resource: 'incidents' });
      }
    });
  });

  describe('no free text leaves the record', () => {
    it('writes ids, kind, action and counts only to logs, audit rows and errors', async () => {
      const lines: string[] = [];
      const capture = (...args: unknown[]) => { lines.push(JSON.stringify(args)); };
      for (const m of ['log', 'warn', 'error', 'debug', 'verbose'] as const) jest.spyOn(Logger.prototype, m).mockImplementation(capture);
      for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) jest.spyOn(console, m).mockImplementation(capture);
      const { service, audit, systemMessages } = setup();
      systemMessages.send.mockRejectedValueOnce(Object.assign(new Error(`could not send ${MESSAGE_A}`), { name: 'SystemMessageError' }));
      const made = await service.create({ ...report, whatWasDone: WHAT_DONE, idempotencyKey: 'retry-key-0001' }, ctx('Teacher'));
      await service.create({ ...report, whatWasDone: WHAT_DONE, idempotencyKey: 'retry-key-0001' }, ctx('Teacher'));
      await service.update(made.incidentId, { schoolId: SCHOOL, location: 'Hall', summary: `${SUMMARY} again`, whatWasDone: `${WHAT_DONE} again`, howTheyAreNow: HOW_NOW }, ctx('Teacher'));
      await service.addNote(SEEDED, { schoolId: SCHOOL, text: NOTE }, ctx('Staff', 'warden-1'));
      await service.tellFamily(SEEDED, { schoolId: SCHOOL, studentId: ASHA, message: MESSAGE_A }, ctx('Principal'));
      await service.close(SEEDED, { schoolId: SCHOOL, actionTaken: ACTION }, ctx('Principal'));
      await service.acknowledge(SEEDED, ASHA, ctx('Parent', 'parent-1'));
      const errors: string[] = [];
      for (const attempt of [
        () => service.addNote(OTHERS, { schoolId: SCHOOL, text: NOTE }, ctx('Teacher')),
        () => service.update(SEEDED, { schoolId: SCHOOL, summary: SUMMARY }, ctx('Teacher')),
        () => service.update(OTHERS, { schoolId: SCHOOL, whatWasDone: WHAT_DONE, howTheyAreNow: HOW_NOW }, ctx('Teacher')),
      ]) await attempt().catch((e: { response?: unknown; message?: string }) => errors.push(JSON.stringify(e.response ?? e.message)));
      expect(lines.length).toBeGreaterThan(0);
      expect(errors).toHaveLength(3);
      const events = JSON.stringify(audit.commit.mock.calls.map((c) => c[3]));
      for (const out of [...lines, ...errors, events]) {
        for (const t of FREE_TEXT) expect(out).not.toContain(t);
      }
    });
  });
});
