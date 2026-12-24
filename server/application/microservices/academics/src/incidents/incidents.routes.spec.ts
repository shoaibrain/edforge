/**
 * #2419 — incidents at the route: the real IncidentsModule (so the warden
 * authority is the one the module provides), the real PermissionGuard and the
 * real service, over HTTP. Identity's permission check answers by the role
 * grants of #2472; only storage, identity, scope and delivery are fakes. A
 * warden is staff who keeps a residence: they get in by that assignment, never
 * by a wider role, and then see only their own current boarders.
 */
import 'reflect-metadata';
import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ZodValidationPipe } from 'nestjs-zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { GlobalExceptionFilter } from '@app/exceptions';
import request = require('supertest');
import { IncidentsModule } from './incidents.module';
import { IncidentKeys, type IncidentRow } from './incident-rules';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { ResidentialWardensService } from '../residential/residential-wardens.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const ASHA = '33333333-3333-4333-8333-333333333333';
const BLAKE = '44444444-4444-4444-8444-444444444444';
const CARO = '55555555-5555-4555-8555-555555555555';
const SEEDED = '66666666-6666-4666-8666-666666666666';
const OTHERS = '77777777-7777-4777-8777-777777777777';

/** #2472's incidents grants: leaders hold all four actions, reporters three, everyone else none. */
const GRANTS: Record<string, string[]> = {
  Principal: ['view', 'create', 'edit', 'manage'],
  VicePrincipal: ['view', 'create', 'edit', 'manage'],
  Counselor: ['view', 'create', 'edit', 'manage'],
  Teacher: ['view', 'create', 'edit'],
  Staff: ['view', 'create', 'edit'],
  Nurse: ['view', 'create', 'edit'],
  Accountant: [],
  Parent: [],
  Student: [],
};

/** Each caller's role at the school, and the residences they keep as a warden. */
const CALLERS: Record<string, { role: string; keeps: string[] }> = {
  'staff-warden': { role: 'Staff', keeps: ['res-1'] },
  'accountant-warden': { role: 'Accountant', keeps: ['res-1'] },
  accountant: { role: 'Accountant', keeps: [] },
  'teacher-1': { role: 'Teacher', keeps: [] },
  'staff-1': { role: 'Staff', keeps: [] },
  'nurse-1': { role: 'Nurse', keeps: [] },
  principal: { role: 'Principal', keeps: [] },
  parent: { role: 'Parent', keeps: [] },
  student: { role: 'Student', keeps: [] },
};

const scopeOf = (role: string): DataScope => {
  if (role === 'Teacher') return { type: 'section', schoolId: SCHOOL, sectionIds: [], studentIds: [], role, staffId: 'staff-t' };
  if (role === 'Parent' || role === 'Student') return { type: 'student', schoolId: SCHOOL, studentIds: [ASHA], role };
  return { type: 'school', schoolId: SCHOOL, role } as DataScope;
};

function incident(over: Partial<IncidentRow>): IncidentRow {
  return {
    tenantId: TENANT, entityKey: IncidentKeys.incident(SCHOOL, SEEDED), entityType: 'DISCIPLINE_INCIDENT',
    gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`, gsi1sk: IncidentKeys.sort('2026-12-20T09:00:00.000Z', SEEDED),
    incidentId: SEEDED, schoolId: SCHOOL, kind: 'discipline', status: 'open', occurredAt: '2026-12-20T09:00:00.000Z',
    summary: 'Pushed a classmate near the library steps', studentIds: [ASHA, BLAKE],
    reportedBy: { userId: 'teacher-1', staffId: 'staff-t', name: 'Pat Reporter' }, reportedAt: '2026-12-20T09:10:00.000Z',
    notes: [], familyNotices: {}, isActive: true,
    createdAt: '2026-12-20T09:10:00.000Z', createdBy: 'teacher-1', updatedAt: '2026-12-20T09:10:00.000Z', updatedBy: 'teacher-1', version: 1,
    ...over,
  };
}

function fakes() {
  const store = new Map<string, Record<string, unknown>>();
  const put = (row: Record<string, unknown>) => store.set(row.entityKey as string, row);
  const student = (id: string, first: string, guardianUserId: string) =>
    put({ tenantId: TENANT, entityKey: `STUDENT#${id}`, studentId: id, firstName: first, lastName: 'Rivera', primarySchoolId: SCHOOL, status: 'active', guardians: [{ guardianId: `g-${first}`, userId: guardianUserId, firstName: 'Morgan', lastName: 'Rivera' }] });
  student(ASHA, 'Asha', 'parent');
  student(BLAKE, 'Blake', 'parent-b');
  student(CARO, 'Caro', 'parent-c');
  put({ tenantId: TENANT, entityKey: 'GUARDIAN_LINK#parent#' + ASHA, studentId: ASHA });
  // Blake boards in residence 1, Caro in residence 2.
  put({ tenantId: TENANT, entityKey: `RESIDENCY#${SCHOOL}#r1`, entityType: 'RESIDENCY', status: 'active', residenceId: 'res-1', studentId: BLAKE });
  put({ tenantId: TENANT, entityKey: `RESIDENCY#${SCHOOL}#r2`, entityType: 'RESIDENCY', status: 'active', residenceId: 'res-2', studentId: CARO });
  put(incident({}) as unknown as Record<string, unknown>);
  put(incident({
    entityKey: IncidentKeys.incident(SCHOOL, OTHERS), incidentId: OTHERS, studentIds: [CARO], entityType: 'CARE_INCIDENT', kind: 'care',
    gsi1sk: IncidentKeys.sort('2026-12-19T09:00:00.000Z', OTHERS), occurredAt: '2026-12-19T09:00:00.000Z',
    reportedBy: { userId: 'nurse-1', staffId: 'staff-n', name: 'Sam Nurse' }, createdBy: 'nurse-1', updatedBy: 'nurse-1',
  }) as unknown as Record<string, unknown>);
  for (const [sid, iid] of [[ASHA, SEEDED], [BLAKE, SEEDED], [CARO, OTHERS]]) put({ tenantId: TENANT, entityKey: IncidentKeys.student(SCHOOL, sid, iid), incidentId: iid, studentId: sid });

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
  const identity = {
    checkPermission: jest.fn().mockImplementation(async (userId: string, resource: string, action: string) =>
      ({ allowed: resource === 'incidents' && (GRANTS[CALLERS[userId]?.role] ?? []).includes(action), reason: 'role grant' })),
    getOwnStaffId: jest.fn().mockResolvedValue({ staffId: 'staff-x', failed: false }),
    getStaffIfExists: jest.fn().mockResolvedValue({ firstName: 'Lee', lastSurname: 'Writer' }),
  };
  const dataScope = { resolveScope: jest.fn().mockImplementation(async (userId: string) => scopeOf(CALLERS[userId].role)) };
  const kept = (c: RequestContext) => new Set(CALLERS[c.userId]?.keeps ?? []);
  const wardens = {
    grants: jest.fn().mockImplementation(async (c: RequestContext) => kept(c).size > 0),
    wardenOf: jest.fn().mockImplementation(async (c: RequestContext) => kept(c)),
  };
  const audit = {
    commit: jest.fn().mockImplementation(async (_c: unknown, _x: unknown, items: Array<{ Put?: { Item: Record<string, unknown> }; Update?: { Key: { entityKey: string }; UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> } }>) => {
      for (const i of items) {
        if (i.Put) put(structuredClone(i.Put.Item));
        const row = i.Update && (store.get(i.Update.Key.entityKey) as Record<string, any> | undefined);
        if (row && i.Update!.UpdateExpression.includes('list_append(notes')) row.notes = [...row.notes, ...(i.Update!.ExpressionAttributeValues[':note'] as unknown[])];
      }
      return 'committed';
    }),
  };
  const systemMessages = { send: jest.fn().mockResolvedValue({ status: 'queued', sendId: 'x', recipients: 1 }) };
  return { dynamoDb, identity, dataScope, wardens, audit, systemMessages };
}

describe('incidents at the route (#2419)', () => {
  let app: INestApplication;
  let f: ReturnType<typeof fakes>;

  beforeEach(async () => {
    for (const level of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadIncidents: 'on' } });
    f = fakes();
    const module = await Test.createTestingModule({ imports: [IncidentsModule] })
      .overrideProvider(DynamoDBClientService).useValue(f.dynamoDb)
      .overrideProvider(IdentityClientService).useValue(f.identity)
      .overrideProvider(DataScopeService).useValue(f.dataScope)
      .overrideProvider(ResidentialWardensService).useValue(f.wardens)
      .overrideProvider(AcademicAuditService).useValue(f.audit)
      .overrideProvider(SystemMessagesService).useValue(f.systemMessages)
      .overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.use((req: { headers: Record<string, string>; user?: unknown }, _res: unknown, next: () => void) => {
      req.user = { tenantId: TENANT, userId: String(req.headers['x-test-user']), email: 'x@example.com', globalRole: 'User' };
      next();
    });
    app.useGlobalFilters(new GlobalExceptionFilter());
    app.useGlobalPipes(new ZodValidationPipe());
    await app.init();
  });

  afterEach(async () => {
    await app?.close();
    delete process.env.CORE_FLAGS_JSON;
    jest.restoreAllMocks();
  });

  const http = () => request(app.getHttpServer());
  const list = (user: string) => http().get('/academics/incidents').query({ schoolId: SCHOOL }).set('x-test-user', user);
  const one = (user: string, id: string) => http().get(`/academics/incidents/${id}`).query({ schoolId: SCHOOL }).set('x-test-user', user);
  const note = (user: string, id: string) => http().post(`/academics/incidents/${id}/notes`).set('x-test-user', user).send({ schoolId: SCHOOL, text: 'Spoke with them after lunch' });
  const close = (user: string) => http().post(`/academics/incidents/${SEEDED}/close`).set('x-test-user', user).send({ schoolId: SCHOOL, actionTaken: 'Both met the counselor' });
  const tell = (user: string) => http().post(`/academics/incidents/${SEEDED}/tell-family`).set('x-test-user', user).send({ schoolId: SCHOOL, studentId: ASHA, message: 'A note about today' });
  const report = (user: string, studentId: string) => http().post('/academics/incidents').set('x-test-user', user)
    .send({ schoolId: SCHOOL, kind: 'discipline', occurredAt: '2026-12-22T10:00:00Z', summary: 'A scuffle at break', students: [{ studentId }] });
  const ids = (res: request.Response) => (res.body.items as Array<{ incidentId: string }>).map((i) => i.incidentId);
  const refusedAtGuard = (res: request.Response, action: string) => {
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).toContain(`Permission denied: incidents:${action}`);
  };

  describe('a Staff-role warden who keeps a residence', () => {
    it('lists and notes on an incident of their boarder, and has nothing on a boarder of another residence', async () => {
      expect(ids(await list('staff-warden').expect(200))).toEqual([SEEDED]);
      const noted = await note('staff-warden', SEEDED).expect(201);
      expect(noted.body.notes).toEqual([expect.objectContaining({ text: 'Spoke with them after lunch' })]);
      expect((await one('staff-warden', OTHERS).expect(404)).body.code).toBe('INCIDENT_NOT_FOUND');
      expect((await note('staff-warden', OTHERS).expect(404)).body.code).toBe('INCIDENT_NOT_FOUND');
    });
  });

  describe('an Accountant-role account that keeps a residence', () => {
    it('is let in only by the warden grant, and sees only its own boarders', async () => {
      expect(ids(await list('accountant-warden').expect(200))).toEqual([SEEDED]);
      expect(f.identity.checkPermission).toHaveBeenCalledWith('accountant-warden', 'incidents', 'view', SCHOOL, expect.anything());
      expect(f.wardens.grants).toHaveBeenCalledWith(expect.objectContaining({ userId: 'accountant-warden', tenantId: TENANT }), SCHOOL);
      expect((await one('accountant-warden', OTHERS).expect(404)).body.code).toBe('INCIDENT_NOT_FOUND');
      await note('accountant-warden', SEEDED).expect(201);
      expect((await report('accountant-warden', ASHA).expect(403)).body.code).toBe('INCIDENT_STUDENT_NOT_IN_RESIDENCE');
      await report('accountant-warden', BLAKE).expect(201);
    });

    it('cannot close or tell the family: those routes take no warden grant', async () => {
      refusedAtGuard(await close('accountant-warden'), 'manage');
      refusedAtGuard(await tell('accountant-warden'), 'manage');
    });

    it('is refused at the guard when the warden authority says no', async () => {
      f.wardens.grants.mockResolvedValue(false);
      refusedAtGuard(await list('accountant-warden'), 'view');
      refusedAtGuard(await note('accountant-warden', SEEDED), 'edit');
      expect(f.dataScope.resolveScope).not.toHaveBeenCalled();
    });
  });

  it('an Accountant who keeps no residence gets 403 at the guard', async () => {
    refusedAtGuard(await list('accountant'), 'view');
    refusedAtGuard(await one('accountant', SEEDED), 'view');
    refusedAtGuard(await report('accountant', BLAKE), 'create');
    refusedAtGuard(await note('accountant', SEEDED), 'edit');
    expect(f.dataScope.resolveScope).not.toHaveBeenCalled();
  });

  describe('Teacher, Staff and Nurse pass the guard and see only their own reports', () => {
    it.each([['teacher-1', [SEEDED]], ['staff-1', []], ['nurse-1', [OTHERS]]])('%s', async (user, own) => {
      expect(ids(await list(user).expect(200))).toEqual(own);
      expect(f.wardens.grants).not.toHaveBeenCalled();
    });

    it('a Teacher cannot close or tell the family', async () => {
      refusedAtGuard(await close('teacher-1'), 'manage');
      refusedAtGuard(await tell('teacher-1'), 'manage');
      expect(f.audit.commit).not.toHaveBeenCalled();
    });

    it('a Principal closes (the same routes are not closed to everyone)', async () => {
      await close('principal').expect(201);
    });
  });

  it.each(['parent', 'student'])('a %s is refused on every staff route', async (user) => {
    refusedAtGuard(await list(user), 'view');
    refusedAtGuard(await one(user, SEEDED), 'view');
    refusedAtGuard(await report(user, ASHA), 'create');
    refusedAtGuard(await note(user, SEEDED), 'edit');
    refusedAtGuard(await close(user), 'manage');
    refusedAtGuard(await tell(user), 'manage');
    expect(f.audit.commit).not.toHaveBeenCalled();
  });
});
