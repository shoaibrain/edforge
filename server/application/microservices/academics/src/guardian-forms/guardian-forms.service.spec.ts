import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { GuardianFormsService, validAnswers, type FormResponseEntity, type GuardianFormEntity } from './guardian-forms.service';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const CHILD = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const FORM = '55555555-5555-4555-8555-555555555555';
const SECTION = '66666666-6666-4666-8666-666666666666';
const SCHOOL_PK = `TENANT#${TENANT}#SCHOOL#${SCHOOL}`;

const ctx = (role: string, userId = 'user-1'): RequestContext => ({ tenantId: TENANT, userId, role, jwtToken: 't', email: 'x@example.com' } as RequestContext);
const guardianScope: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: [CHILD], role: 'Parent' };
const studentScope: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: [CHILD], role: 'Student' };
const principalScope: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Principal' };
const teacherScope: DataScope = { type: 'section', schoolId: SCHOOL, sectionIds: [SECTION], studentIds: [CHILD], role: 'Teacher' };
const accountantScope: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Accountant' };

const questions = [
  { id: 'consent', type: 'yes_no' as const, label: 'May your child join the trip?', required: true },
  { id: 'meal', type: 'choice' as const, label: 'Lunch', options: ['veg', 'non-veg'], required: false },
];

function form(over: Partial<GuardianFormEntity> = {}): GuardianFormEntity {
  return {
    tenantId: TENANT, entityKey: `FORM#${SCHOOL}#${FORM}`, entityType: 'GUARDIAN_FORM',
    gsi1pk: SCHOOL_PK, gsi1sk: `FORM#2026-12-20#${FORM}`,
    formId: FORM, schoolId: SCHOOL, title: 'Zoo trip', dueDate: '2026-12-20', questions, requiresSignature: true,
    status: 'published', isActive: true,
    createdAt: '2026-12-16T00:00:00.000Z', createdBy: 'principal-1', updatedAt: '2026-12-16T00:00:00.000Z', updatedBy: 'principal-1', version: 1,
    ...over,
  };
}

function response(studentId: string, over: Partial<FormResponseEntity> = {}): FormResponseEntity {
  return {
    tenantId: TENANT, entityKey: `FORM_RESPONSE#${SCHOOL}#${FORM}#${studentId}`, entityType: 'FORM_RESPONSE',
    formId: FORM, schoolId: SCHOOL, studentId, answers: { consent: true },
    submittedBy: 'parent-1', submittedAt: '2026-12-17T01:00:00.000Z',
    createdAt: '2026-12-17T01:00:00.000Z', createdBy: 'parent-1', updatedAt: '2026-12-17T01:00:00.000Z', updatedBy: 'parent-1', version: 1,
    ...over,
  };
}

function setup(scope: DataScope, opts: { form?: GuardianFormEntity; responses?: FormResponseEntity[]; students?: Array<{ studentId: string; status?: string; grade?: string }>; enrollments?: Array<{ studentId: string; sectionId: string }> } = {}) {
  const responses = opts.responses ?? [];
  const students = opts.students ?? [{ studentId: CHILD }, { studentId: OTHER }];
  const studentRow = (s: { studentId: string; status?: string; grade?: string }) => ({
    entityType: 'STUDENT', studentId: s.studentId, status: s.status ?? 'active', currentGradeLevel: s.grade ?? '5', gsi1pk: SCHOOL_PK,
  });
  const send = jest.fn().mockResolvedValue({ Items: opts.form ? [opts.form] : [] });
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({ send }),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('STUDENT#')) {
        const s = students.find((x) => key === `STUDENT#${x.studentId}`);
        return s ? studentRow(s) : null;
      }
      if (key.startsWith('FORM_RESPONSE#')) return responses.find((r) => r.entityKey === key) ?? null;
      if (key.startsWith('FORM#')) return opts.form ?? null;
      return null;
    }),
    query: jest.fn().mockResolvedValue({ items: responses }),
    queryGSI: jest.fn().mockImplementation(async (_c: unknown, index: string, pk: string, sk: string) => {
      if (index === 'GSI1' && sk === 'STUDENT#') return { items: students.map(studentRow) };
      if (index === 'GSI1') return { items: (opts.enrollments ?? []).filter((e) => sk === `SEC_ENROLL#${e.sectionId}#`).map((e) => ({ ...e, isActive: true })) };
      return { items: (opts.enrollments ?? []).filter((e) => e.studentId === pk).map((e) => ({ ...e, schoolId: SCHOOL, isActive: true, enrolledAt: '2026-04-01' })) };
    }),
    batchGetItems: jest.fn().mockImplementation(async (_c: unknown, keys: Array<{ entityKey: string }>) => responses.filter((r) => keys.some((k) => k.entityKey === r.entityKey))),
  };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    checkStudentInScope: jest.fn().mockImplementation(async (s: DataScope, id: string) => s.type === 'school' || (s.studentIds ?? []).includes(id)),
  };
  const identityClient = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const service = new GuardianFormsService(dynamoDb as never, dataScope as never, identityClient as never, audit as never);
  return { service, dynamoDb, audit, send };
}

describe('GuardianFormsService (#1778)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadGuardianForms: 'on' } });
    jest.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  const draft = { title: 'Zoo trip', dueDate: '2026-12-20', questions, requiresSignature: true, publish: false };

  it('is 404 while the flag is off', async () => {
    delete process.env.CORE_FLAGS_JSON;
    await expect(setup(principalScope).service.create(SCHOOL, draft, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'FORMS_DISABLED' } });
  });

  it('lets a principal write a draft, keyed by due date under the school partition, audited without answers', async () => {
    const { service, audit } = setup(principalScope);
    const out = await service.create(SCHOOL, draft, ctx('Principal'));
    expect(out.status).toBe('draft');
    const item = audit.commit.mock.calls[0][2][0].Put.Item;
    expect(item.entityKey).toBe(`FORM#${SCHOOL}#${out.formId}`);
    expect(item.gsi1pk).toBe(SCHOOL_PK);
    expect(item.gsi1sk).toBe(`FORM#2026-12-20#${out.formId}`);
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'FORM_CREATED', after: { questions: 2, requiresSignature: true } });
  });

  it('refuses a teacher writing a form', async () => {
    await expect(setup(teacherScope).service.create(SCHOOL, draft, ctx('Teacher'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses publishing with a due date already past', async () => {
    await expect(setup(principalScope).service.create(SCHOOL, { ...draft, dueDate: '2026-12-16', publish: true }, ctx('Principal')))
      .rejects.toMatchObject({ response: { code: 'FORM_PAST_DUE' } });
  });

  it('locks questions once published', async () => {
    const { service } = setup(principalScope, { form: form() });
    await expect(service.update(SCHOOL, FORM, { questions: [], version: 1 }, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'FORM_QUESTIONS_LOCKED' } });
  });

  it('publishes a draft, then closes it, each audited with its own action', async () => {
    const { service, audit } = setup(principalScope, { form: form({ status: 'draft' }) });
    expect((await service.update(SCHOOL, FORM, { action: 'publish', version: 1 }, ctx('Principal'))).status).toBe('published');
    expect(audit.commit.mock.calls[0][3][0].action).toBe('FORM_PUBLISHED');
    const closing = setup(principalScope, { form: form() });
    await closing.service.update(SCHOOL, FORM, { action: 'close', version: 1 }, ctx('Principal'));
    expect(closing.audit.commit.mock.calls[0][3][0].action).toBe('FORM_CLOSED');
  });

  it('is 404 for a malformed form id or a form in another school', async () => {
    await expect(setup(principalScope, { form: form() }).service.get(SCHOOL, 'FORM#x', ctx('Principal'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(setup(principalScope, { form: form({ schoolId: OTHER }) }).service.get(SCHOOL, FORM, ctx('Principal'))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('hides a draft from families, and a form for another grade', async () => {
    await expect(setup(guardianScope, { form: form({ status: 'draft' }) }).service.get(SCHOOL, FORM, ctx('Parent'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(setup(guardianScope, { form: form({ gradeLevels: ['9'] }) }).service.get(SCHOOL, FORM, ctx('Parent'))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('lists forms for a family with each linked child and when it was answered', async () => {
    const { service } = setup(guardianScope, { form: form(), responses: [response(CHILD)] });
    const out = await service.list({ schoolId: SCHOOL }, ctx('Parent'));
    expect(out.items[0].children).toEqual([{ studentId: CHILD, submittedAt: '2026-12-17T01:00:00.000Z' }]);
  });

  it('records a guardian answer with a typed-name signature, audited without the answers', async () => {
    const { service, audit } = setup(guardianScope, { form: form() });
    const out = await service.submit(SCHOOL, FORM, CHILD, { answers: { consent: true, meal: 'veg' }, signatureName: 'Sita Sharma' }, ctx('Parent', 'parent-1'));
    expect(out.signature).toMatchObject({ name: 'Sita Sharma', signedBy: 'parent-1' });
    const [check, put] = audit.commit.mock.calls[0][2];
    expect(check.ConditionCheck.ExpressionAttributeValues).toMatchObject({ ':published': 'published', ':today': '2026-12-17', ':fv': 1 });
    expect(put.Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(put.Put.Item.entityKey).toBe(`FORM_RESPONSE#${SCHOOL}#${FORM}#${CHILD}`);
    expect(audit.commit.mock.calls[0][3][0]).toEqual(expect.objectContaining({ action: 'FORM_RESPONSE_SUBMITTED', after: { studentId: CHILD, signed: true, changed: false } }));
  });

  it('changes an earlier answer only with its version', async () => {
    const { service, audit } = setup(guardianScope, { form: form(), responses: [response(CHILD)] });
    await expect(service.submit(SCHOOL, FORM, CHILD, { answers: { consent: false }, signatureName: 'Sita Sharma' }, ctx('Parent')))
      .rejects.toMatchObject({ response: { code: 'FORM_RESPONSE_EXISTS' } });
    const out = await service.submit(SCHOOL, FORM, CHILD, { answers: { consent: false }, signatureName: 'Sita Sharma', version: 1 }, ctx('Parent'));
    expect(out.version).toBe(2);
    expect(audit.commit.mock.calls[0][2][1].Put.ExpressionAttributeValues).toEqual({ ':v': 1 });
  });

  it('refuses an answer past the due date, on a closed form, without a signature, or by a student', async () => {
    await expect(setup(guardianScope, { form: form({ dueDate: '2026-12-16' }) }).service.submit(SCHOOL, FORM, CHILD, { answers: { consent: true }, signatureName: 'Sita Sharma' }, ctx('Parent')))
      .rejects.toMatchObject({ response: { code: 'FORM_PAST_DUE' } });
    await expect(setup(guardianScope, { form: form({ status: 'closed' }) }).service.submit(SCHOOL, FORM, CHILD, { answers: { consent: true }, signatureName: 'Sita Sharma' }, ctx('Parent')))
      .rejects.toMatchObject({ response: { code: 'FORM_NOT_OPEN' } });
    await expect(setup(guardianScope, { form: form() }).service.submit(SCHOOL, FORM, CHILD, { answers: { consent: true } }, ctx('Parent')))
      .rejects.toMatchObject({ response: { code: 'FORM_SIGNATURE_REQUIRED' } });
    await expect(setup(studentScope, { form: form() }).service.submit(SCHOOL, FORM, CHILD, { answers: { consent: true } }, ctx('Student')))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('is 404 for a child not linked to the guardian or outside the form\'s audience', async () => {
    await expect(setup(guardianScope, { form: form() }).service.submit(SCHOOL, FORM, OTHER, { answers: { consent: true } }, ctx('Parent')))
      .rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
    await expect(setup(guardianScope, { form: form({ sectionIds: [SECTION] }) }).service.submit(SCHOOL, FORM, CHILD, { answers: { consent: true } }, ctx('Parent')))
      .rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
  });

  it('checks answers against the questions', () => {
    expect(() => validAnswers(questions, { meal: 'veg' })).toThrow(BadRequestException);
    expect(() => validAnswers(questions, { consent: 'yes' })).toThrow(BadRequestException);
    expect(() => validAnswers(questions, { consent: true, meal: 'fish' })).toThrow(BadRequestException);
    expect(() => validAnswers(questions, { consent: true, other: 'x' })).toThrow(BadRequestException);
    expect(validAnswers(questions, { consent: true })).toEqual({ consent: true });
  });

  it('lists the students with no answer yet, in pages, from the audience roster', async () => {
    const third = '77777777-7777-4777-8777-777777777777';
    const { service } = setup(principalScope, {
      form: form({ gradeLevels: ['5'] }),
      responses: [response(CHILD)],
      students: [{ studentId: CHILD }, { studentId: OTHER }, { studentId: third }, { studentId: '88888888-8888-4888-8888-888888888888', grade: '9' }, { studentId: '99999999-9999-4999-8999-999999999999', status: 'withdrawn' }],
    });
    const first = await service.listResponses(SCHOOL, FORM, { schoolId: SCHOOL, state: 'missing', limit: 1 }, ctx('Principal'));
    expect(first).toMatchObject({ missingStudentIds: [OTHER], missingTotal: 2 });
    const next = await service.listResponses(SCHOOL, FORM, { schoolId: SCHOOL, state: 'missing', limit: 1, cursor: first.nextCursor }, ctx('Principal'));
    expect(next.missingStudentIds).toEqual([third]);
    expect(next.nextCursor).toBeUndefined();
  });

  it('shows a teacher only their own students\' answers, and refuses other staff', async () => {
    const { service } = setup(teacherScope, { form: form(), responses: [response(CHILD), response(OTHER)] });
    const out = await service.listResponses(SCHOOL, FORM, { schoolId: SCHOOL, state: 'answered', limit: 50 }, ctx('Teacher'));
    expect(out.items?.map((r) => r.studentId)).toEqual([CHILD]);
    await expect(service.getResponse(SCHOOL, FORM, OTHER, ctx('Teacher'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(setup(accountantScope, { form: form() }).service.listResponses(SCHOOL, FORM, { schoolId: SCHOOL, state: 'answered', limit: 50 }, ctx('Accountant')))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses a cursor from another list', async () => {
    const cursor = Buffer.from(JSON.stringify({ tenantId: TENANT, entityKey: `NOTICE#${SCHOOL}#x` })).toString('base64');
    await expect(setup(principalScope, { form: form() }).service.listResponses(SCHOOL, FORM, { schoolId: SCHOOL, state: 'answered', limit: 50, cursor }, ctx('Principal')))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('lets a guardian read their own child\'s answer', async () => {
    const out = await setup(guardianScope, { form: form(), responses: [response(CHILD)] }).service.getResponse(SCHOOL, FORM, CHILD, ctx('Parent'));
    expect(out.answers).toEqual({ consent: true });
  });

  describe('a teacher writes forms for their own classrooms (#2423)', () => {
    const teacherOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadGuardianForms: 'on', acadTeacherNotices: 'on' } }); };
    const own = { ...draft, sectionIds: [SECTION] };
    const mine = (over: Partial<GuardianFormEntity> = {}) => form({ sectionIds: [SECTION], createdBy: 'teacher-1', ...over });

    it('stays refused while acadTeacherNotices is off', async () => {
      await expect(setup(teacherScope).service.create(SCHOOL, own, ctx('Teacher', 'teacher-1'))).rejects.toMatchObject({ response: { code: 'FORM_MANAGERS_ONLY' } });
    });

    it('writes a form for their own classroom', async () => {
      teacherOn();
      const { service, audit } = setup(teacherScope);
      const out = await service.create(SCHOOL, own, ctx('Teacher', 'teacher-1'));
      expect(out).toMatchObject({ sectionIds: [SECTION] });
      expect(audit.commit).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['the whole school', draft],
      ['a grade', { ...draft, sectionIds: [SECTION], gradeLevels: ['5'] }],
      ['a classroom they do not teach', { ...draft, sectionIds: [OTHER] }],
    ])('refuses %s', async (_label, body) => {
      teacherOn();
      const { service, audit } = setup(teacherScope);
      await expect(service.create(SCHOOL, body as never, ctx('Teacher', 'teacher-1'))).rejects.toMatchObject({ response: { code: 'FORM_TEACHER_OWN_CLASSES_ONLY' } });
      expect(audit.commit).not.toHaveBeenCalled();
    });

    it('edits only their own form and cannot widen it', async () => {
      teacherOn();
      expect((await setup(teacherScope, { form: mine() }).service.update(SCHOOL, FORM, { action: 'close', version: 1 }, ctx('Teacher', 'teacher-1'))).status).toBe('closed');
      await expect(setup(teacherScope, { form: form() }).service.update(SCHOOL, FORM, { action: 'close', version: 1 }, ctx('Teacher', 'teacher-1')))
        .rejects.toMatchObject({ response: { code: 'FORM_TEACHER_OWN_ONLY' } });
      await expect(setup(teacherScope, { form: form({ status: 'draft' }) }).service.update(SCHOOL, FORM, { title: 'x', version: 1 }, ctx('Teacher', 'teacher-1')))
        .rejects.toBeInstanceOf(NotFoundException);
      await expect(setup(teacherScope, { form: mine({ status: 'draft' }) }).service.update(SCHOOL, FORM, { sectionIds: null, version: 1 }, ctx('Teacher', 'teacher-1')))
        .rejects.toMatchObject({ response: { code: 'FORM_TEACHER_OWN_CLASSES_ONLY' } });
    });

    it('sees their own drafts, not another author\'s', async () => {
      teacherOn();
      expect((await setup(teacherScope, { form: mine({ status: 'draft' }) }).service.get(SCHOOL, FORM, ctx('Teacher', 'teacher-1'))).status).toBe('draft');
      await expect(setup(teacherScope, { form: form({ status: 'draft' }) }).service.get(SCHOOL, FORM, ctx('Teacher', 'teacher-1'))).rejects.toBeInstanceOf(NotFoundException);
      const listed = await setup(teacherScope, { form: mine({ status: 'draft' }) }).service.list({ schoolId: SCHOOL }, ctx('Teacher', 'teacher-1'));
      expect(listed.items).toHaveLength(1);
      expect((await setup(teacherScope, { form: form({ status: 'draft' }) }).service.list({ schoolId: SCHOOL }, ctx('Teacher', 'teacher-1'))).items).toHaveLength(0);
    });

    it('still reads answers of their own students only', async () => {
      teacherOn();
      const out = await setup(teacherScope, { form: mine(), responses: [response(CHILD), response(OTHER)] })
        .service.listResponses(SCHOOL, FORM, { schoolId: SCHOOL, state: 'answered', limit: 50 }, ctx('Teacher', 'teacher-1'));
      expect(out.items.map((r) => r.studentId)).toEqual([CHILD]);
    });
  });

  describe('unanswered (#2421)', () => {
    it('gives form writers the open form and its students with no answer yet', async () => {
      const { service } = setup(principalScope, { form: form(), responses: [response(CHILD)] });
      const out = await service.unanswered(SCHOOL, FORM, ctx('Principal'));
      expect(out.today).toBe('2026-12-17');
      expect(out.students.map((s) => s.studentId)).toEqual([OTHER]);
    });

    it('is only for form writers', async () => {
      await expect(setup(teacherScope, { form: form() }).service.unanswered(SCHOOL, FORM, ctx('Teacher'))).rejects.toBeInstanceOf(ForbiddenException);
      await expect(setup(guardianScope, { form: form() }).service.unanswered(SCHOOL, FORM, ctx('Parent'))).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('is 409 for a draft, closed or past-due form', async () => {
      for (const f of [form({ status: 'draft' }), form({ status: 'closed' }), form({ dueDate: '2026-12-16' })]) {
        await expect(setup(principalScope, { form: f }).service.unanswered(SCHOOL, FORM, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'FORM_NOT_OPEN' } });
      }
    });
  });
});
