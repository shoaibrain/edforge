/**
 * Who reads published result cards without `result-cards:view`
 * (`acadResultsRead`). Real guard, controller, services and DataScopeService
 * over identity's real role rows.
 */
import { createAccessHarness, roleTable, SCHOOL, TENANT, type Persona, type Principal } from '../../../../test/access-harness';
import { PermissionGuard } from '../common/guards/permission.guard';
import { DataScopeService } from '../common/services/data-scope.service';
import { EntityKeyBuilder, GSIKeyBuilder } from '../common/entities/base.entity';
import { ResultCardsController } from './result-cards.controller';
import { ResultCardsService } from './result-cards.service';
import { PortalResultsService } from './portal-results.service';

type Row = Record<string, any>;

const YEAR = 'dddddddd-0000-4000-8000-000000000001';
const EXAM = 'cccccccc-0000-4000-8000-000000000001';
const scope = GSIKeyBuilder.schoolScope(TENANT, SCHOOL);

class Table {
  private readonly items = new Map<string, Row>();
  private readonly indexes: Array<{ index: string; pk: string; sk: string; key: string }> = [];
  put(entityKey: string, row: Row, ...indexes: Array<[string, string, string]>) {
    this.items.set(entityKey, { tenantId: TENANT, entityKey, isActive: true, ...row });
    for (const [index, pk, sk] of indexes) this.indexes.push({ index, pk, sk, key: entityKey });
  }
  async getClient() { return {}; }
  async getItem(_c: unknown, tenantId: string, entityKey: string) {
    const row = this.items.get(entityKey);
    return row && row.tenantId === tenantId ? { ...row } : null;
  }
  async batchGetItems() { return []; }
  async query(_c: unknown, _tenantId: string, prefix: string) {
    return { items: [...this.items.values()].filter((r) => r.entityKey.startsWith(prefix)), hasMore: false };
  }
  async queryGSI(_c: unknown, index: string, pk: string, prefix: string, _op?: string, filter?: string, values: Row = {}) {
    const clauses = (filter ?? '').split(' AND ').filter((c) => c.includes(' = ')).map((c) => c.split(' = '));
    const items = this.indexes
      .filter((i) => i.index === index && i.pk === pk && i.sk.startsWith(prefix))
      .map((i) => this.items.get(i.key)!)
      .filter((r) => clauses.every(([field, v]) => r[field] === values[v]));
    return { items: items.map((r) => ({ ...r })), hasMore: false };
  }
}

const uuid = (n: number) => `eeeeeeee-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** 1: the parent's child, in the teacher's class. 2: another child of that class. 3: the student persona, in another class. */
const [CHILD, CLASSMATE, SELF] = [uuid(1), uuid(2), uuid(3)];
const enrollmentOf = (studentId: string) => `enr-${studentId}`;
const cardOf = (studentId: string, status = 'published') => `card-${status}-${studentId}`;

function seed(table: Table, teaches: 'class' | 'subject') {
  const student = (studentId: string, extra: Row) => {
    table.put(EntityKeyBuilder.student(studentId), { entityType: 'STUDENT', studentId, primarySchoolId: SCHOOL, ...extra },
      ['GSI1', scope, `STUDENT#${studentId}`]);
    table.put(`ENROLLMENT-${studentId}`, { studentId, schoolId: SCHOOL, enrollmentId: enrollmentOf(studentId) },
      ['GSI2', studentId, `ENROLLMENT#${studentId}`]);
    for (const status of ['published', 'draft']) {
      const cardId = cardOf(studentId, status);
      table.put(EntityKeyBuilder.resultCard(enrollmentOf(studentId), cardId), {
        cardId, studentId, schoolId: SCHOOL, enrollmentId: enrollmentOf(studentId), examId: EXAM, termId: 't1', academicYearId: YEAR,
        status, classRank: 4, sectionRank: 2, publishedBy: 'principal-user', createdBy: 'batch', updatedBy: 'principal-user',
        courseScores: [{ courseId: 'c1', classAverage: 61.5, highestInClass: 90, rawScore: 70 }],
      }, ['GSI2', `enrollment#${enrollmentOf(studentId)}`, `result-card#${cardId}`], ['GSI3', `exam#${EXAM}`, `result-card#${cardId}`]);
    }
  };
  student(CHILD, { guardians: [{ userId: 'persona-parent' }] });
  student(CLASSMATE, { guardians: [{ userId: 'someone-else' }] });
  student(SELF, { portalUserId: 'persona-student', guardians: [] });
  table.put(`GUARDIAN_LINK#persona-parent#${CHILD}`, { studentId: CHILD });

  const room = (sectionId: string, sectionNumber: string, staffId: string, students: string[], keepsDailyRegister = true) => {
    table.put(EntityKeyBuilder.section(SCHOOL, sectionId), {
      entityType: 'SECTION', sectionId, schoolId: SCHOOL, courseId: 'c1', academicYearId: YEAR, gradeLevel: '6', sectionNumber,
      keepsDailyRegister, staff: [{ staffId, classroomPosition: 'TeacherOfRecord' }],
    }, ['GSI1', scope, `SECTION#${sectionId}`]);
    for (const studentId of students) {
      table.put(`SEC_ENROLL#${sectionId}#${studentId}`, { studentId }, ['GSI1', scope, `SEC_ENROLL#${sectionId}#${studentId}`]);
    }
  };
  room('room-a', '6 A', teaches === 'class' ? 'staff-teacher' : 'staff-other', [CHILD, CLASSMATE]);
  room('room-b', '6 B', 'staff-other', [SELF]);
  if (teaches === 'subject') room('room-a2', '6 A', 'staff-teacher', [CHILD, CLASSMATE], false);
}

function build(flag: 'on' | 'off' = 'on', teaches: 'class' | 'subject' = 'class') {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadResultsRead: flag } });
  const table = new Table();
  seed(table, teaches);
  let dataScope!: DataScopeService;
  const h = createAccessHarness({
    service: 'academics',
    guards: new Map([[PermissionGuard, (reflector: any, identity: any) => {
      dataScope = new DataScopeService(identity, table as never);
      return new PermissionGuard(reflector, identity, undefined, dataScope);
    }]]),
  });
  const identity = h.identityClient;
  jest.spyOn(identity, 'getTenantTimezone' as never).mockResolvedValue('UTC' as never);
  jest.spyOn(identity, 'getCurrentAcademicYear' as never).mockResolvedValue({ yearId: YEAR } as never);
  const getUserRole = identity.getUserRole.bind(identity);
  jest.spyOn(identity, 'getUserRole').mockImplementation(async (...args: unknown[]) => {
    const role = await getUserRole(...args);
    return role && args[0] === 'persona-teacher' ? { ...role, staffId: 'staff-teacher' } : role;
  });
  const controller = new ResultCardsController(
    new ResultCardsService(table as never, {} as never, {} as never),
    new PortalResultsService(table as never, identity, dataScope),
  );
  const personas = new Map<Persona, Promise<Principal>>();
  const persona = (p: Persona): Promise<Principal> => {
    if (!personas.has(p)) personas.set(p, h.persona(p));
    return personas.get(p)!;
  };
  const list = async (p: Persona, query: Row = {}) => {
    let body: any;
    const outcome = await h.call(await persona(p),
      { controller: ResultCardsController, handler: ResultCardsController.prototype.listResultCards, query: { schoolId: SCHOOL, ...query } },
      async (tenant, req) => {
        body = await controller.listResultCards(SCHOOL, query.examId, undefined as never, undefined as never, undefined as never,
          query.studentId, query.status, undefined as never, undefined as never, undefined as never, undefined as never, tenant as never, req as never);
      });
    return { outcome, students: body?.items.map((c: Row) => c.studentId).sort(), items: body?.items as Row[] };
  };
  const get = async (p: Persona, studentId: string, status = 'published') => {
    let body: any;
    const outcome = await h.call(await persona(p),
      { controller: ResultCardsController, handler: ResultCardsController.prototype.getResultCard, query: { schoolId: SCHOOL } },
      async (tenant, req) => {
        body = await controller.getResultCard(cardOf(studentId, status), enrollmentOf(studentId), tenant as never, req as never, SCHOOL);
      });
    return { outcome: outcome.allowed === true ? 'allow' : outcome.status, body };
  };
  /** A second published card of one student, differing from the first only in `row`. Read it with `get(p, studentId, name)`. */
  const extra = (studentId: string, name: string, row: Row) => {
    const cardId = cardOf(studentId, name);
    table.put(EntityKeyBuilder.resultCard(enrollmentOf(studentId), cardId), {
      cardId, studentId, schoolId: SCHOOL, enrollmentId: enrollmentOf(studentId), examId: EXAM, academicYearId: YEAR,
      status: 'published', courseScores: [], ...row,
    }, ['GSI2', `enrollment#${enrollmentOf(studentId)}`, `result-card#${cardId}`]);
    return cardId;
  };
  return { h, controller, list, get, extra, table };
}

afterEach(() => {
  delete process.env.CORE_FLAGS_JSON;
  jest.restoreAllMocks();
});

describe('published results for families, students and class teachers', () => {
  it.each([
    ['Parent', [CHILD]],
    ['Student', [SELF]],
    ['Teacher', [CHILD, CLASSMATE]],
  ] as const)('%s lists published cards only, their own', async (p, expected) => {
    for (const query of [{}, { examId: EXAM }]) {
      const { list } = build();
      const out = await list(p, query);
      expect(out.students).toEqual(expected);
      expect(out.items.every((c) => c.status === 'published')).toBe(true);
    }
  });

  it('asking for another child or for drafts returns nothing', async () => {
    const { list } = build();
    expect((await list('Parent', { studentId: CLASSMATE })).students).toEqual([]);
    expect((await list('Parent', { status: 'draft' })).students).toEqual([]);
    expect((await list('Teacher', { studentId: SELF })).students).toEqual([]);
  });

  it('one card: own or class only, never a draft', async () => {
    const { get } = build();
    expect((await get('Parent', CHILD)).outcome).toBe('allow');
    expect((await get('Parent', CLASSMATE)).outcome).toBe(404);
    expect((await get('Parent', CHILD, 'draft')).outcome).toBe(404);
    expect((await get('Student', SELF)).outcome).toBe('allow');
    expect((await get('Student', CHILD)).outcome).toBe(404);
    expect((await get('Teacher', CLASSMATE)).outcome).toBe('allow');
    expect((await get('Teacher', SELF)).outcome).toBe(404);
    expect((await get('Teacher', CHILD, 'draft')).outcome).toBe(404);
  });

  it('one card of another school is not found', async () => {
    const { get, extra } = build();
    extra(CHILD, 'other-school', { schoolId: 'bbbbbbbb-0000-4000-8000-000000000002' });
    expect((await get('Parent', CHILD, 'other-school')).outcome).toBe(404);
  });

  it('a class teacher gets no card a pupil had in an earlier school year', async () => {
    const { get, list, extra } = build();
    const old = extra(CLASSMATE, 'last-year', { academicYearId: 'dddddddd-0000-4000-8000-000000000000' });
    expect((await get('Teacher', CLASSMATE, 'last-year')).outcome).toBe(404);
    expect((await list('Teacher')).items.map((c) => c.cardId)).not.toContain(old);
  });

  it('a removed card is not returned', async () => {
    const { get, list, extra } = build();
    const removed = extra(CHILD, 'removed', { isActive: false });
    expect((await get('Parent', CHILD, 'removed')).outcome).toBe(404);
    expect((await list('Parent')).items.map((c) => c.cardId)).not.toContain(removed);
  });

  it('a class teacher reads the position within the grade, not the stored one', async () => {
    const { get, list } = build();
    // Stored as 4th; both pupils of the class have the same total, so both are 1st.
    expect((await get('Teacher', CHILD)).body.classRank).toBe(1);
    expect((await list('Teacher')).items.map((c) => c.classRank)).toEqual([1, 1]);
  });

  it('a family gets no rank, class figure or staff id', async () => {
    const { get } = build();
    const card = (await get('Parent', CHILD)).body;
    expect(card).toMatchObject({ classRank: null, sectionRank: null, publishedBy: null });
    expect(card.createdBy).toBeUndefined();
    expect(card.courseScores[0]).toMatchObject({ rawScore: 70, classAverage: null, highestInClass: null });
  });

  it('a teacher who only teaches a subject to the class is not its class teacher', async () => {
    const { list } = build('on', 'subject');
    expect((await list('Teacher')).students).toEqual([]);
  });

  const listRoute = { controller: ResultCardsController, handler: ResultCardsController.prototype.listResultCards, query: { schoolId: SCHOOL } };

  it('with the switch off, families and teachers are refused as before', async () => {
    const { h } = build('off');
    const out = await roleTable(h, listRoute, async () => undefined, ['Parent', 'Student', 'Teacher']);
    expect(out).toEqual({ Parent: 403, Student: 403, Teacher: 403 });
  });

  it('opens the two reads to nobody else, and no write', async () => {
    const { h } = build();
    const read = await roleTable(h, listRoute, async () => undefined, ['Accountant', 'Staff', 'Counselor', 'Nurse', 'NoRole', 'InactiveRole', 'ExpiredRole', 'OtherSchoolRole']);
    expect(Object.values(read)).toEqual(Array(8).fill(403));
    const write = await roleTable(h, { ...listRoute, handler: ResultCardsController.prototype.publishResultCard }, async () => undefined, ['Parent', 'Student', 'Teacher']);
    expect(write).toEqual({ Parent: 403, Student: 403, Teacher: 403 });
  });
});

describe('cards of a publish run that is not released', () => {
  it.each(['open', 'held'])('are read by no family, student or class teacher while the run is %s', async (state) => {
    for (const [p, child] of [['Parent', CHILD], ['Student', SELF], ['Teacher', CHILD]] as const) {
      const { list, get, table } = build();
      for (const studentId of [CHILD, CLASSMATE, SELF]) {
        const key = EntityKeyBuilder.resultCard(enrollmentOf(studentId), cardOf(studentId));
        table.put(key, { ...(await table.getItem(null, TENANT, key))!, publishRunId: 'r1' },
          ['GSI2', `enrollment#${enrollmentOf(studentId)}`, `result-card#${cardOf(studentId)}`], ['GSI3', `exam#${EXAM}`, `result-card#${cardOf(studentId)}`]);
      }
      table.put(EntityKeyBuilder.resultPublishRun(SCHOOL, EXAM), { runId: 'r1', state });
      for (const query of [{}, { examId: EXAM }]) expect((await list(p, query)).students).toEqual([]);
      expect((await get(p, child)).outcome).toBe(404);
    }
  });
});
