import { BadRequestException, ConflictException } from '@nestjs/common';
import { GradeLevelRulesService } from './grade-level-rules.service';
import type { RequestContext } from '../common/entities/base.entity';

const context: RequestContext = { userId: 'u1', tenantId: 't1', email: 'op@school.test', role: 'TenantAdmin', jwtToken: 'jwt' };
const SCHOOL = 'school-1';
const COURSE = '22222222-2222-4222-8222-222222222222';

function make(archetype: string | undefined, settings: unknown = null) {
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('CURRICULUM_SETTINGS#') ? settings : null)),
    getTableName: jest.fn().mockReturnValue('academics'),
  };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL }),
    filterByStudentScope: jest.fn((_scope: unknown, items: unknown[]) => items),
  };
  const service = new GradeLevelRulesService(db as never, audit as never, dataScope as never);
  (service as unknown as { _tenantMetadataReader: unknown })._tenantMetadataReader = { getArchetype: jest.fn().mockResolvedValue(archetype) };
  return { service, db, audit, dataScope };
}

describe('GradeLevelRulesService (ACAD-2.B08)', () => {
  it('serves the PABSON bands with no replacement before the school saves one', async () => {
    const { service } = make('PABSON');
    const rules = await service.getRules(SCHOOL, context);
    expect(rules).toMatchObject({
      schoolId: SCHOOL, archetype: 'PABSON', curriculumRef: 'CDC_NCF_2076', localSubjectReplacement: { replacedBy: null, version: 0 },
      requirementLabels: { compulsory: 'Compulsory', optional: 'Optional', school_added: 'School-added' },
    });
    expect(rules.bands.map((b) => b.key)).toEqual(['pre_primary', 'grades_1_3', 'grades_4_8', 'grades_9_10', 'grades_11_12']);
  });

  it('serves GENERIC as empty rules, and an unresolved archetype as no rules', async () => {
    expect(await make('GENERIC').service.getRules(SCHOOL, context)).toMatchObject({ archetype: 'GENERIC', bands: [] });
    expect(await make(undefined).service.getRules(SCHOOL, context)).toMatchObject({ archetype: null, version: null, bands: [], requirementLabels: {} });
  });

  it('layers the school replacement over the rules', async () => {
    const saved = { localSubjectReplacement: { academicSubject: 'english' }, version: 3, updatedAt: 'then', updatedBy: 'u2' };
    expect((await make('PABSON', saved).service.getRules(SCHOOL, context)).localSubjectReplacement)
      .toEqual({ replacedBy: { academicSubject: 'english' }, version: 3, updatedAt: 'then', updatedBy: 'u2' });
  });

  it('creates the setting with its audit row in one transaction, only if absent', async () => {
    const { service, audit } = make('PABSON');
    await service.setLocalSubjectReplacement(SCHOOL, { replacedBy: { academicSubject: 'english' } }, context);
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put).toMatchObject({
      Item: { entityKey: `CURRICULUM_SETTINGS#${SCHOOL}`, localSubjectReplacement: { academicSubject: 'english' }, version: 1 },
      ConditionExpression: 'attribute_not_exists(entityKey)',
    });
    expect(events[0]).toMatchObject({
      action: 'CURRICULUM_LOCAL_SUBJECT_REPLACED', target: { type: 'CURRICULUM_SETTINGS', id: SCHOOL },
      before: { localSubjectReplacement: null }, after: { localSubjectReplacement: { academicSubject: 'english' } },
    });
  });

  it('clears the setting on the stored version', async () => {
    const { service, audit } = make('PABSON', { localSubjectReplacement: { academicSubject: 'english' }, version: 2, createdAt: 'a', createdBy: 'b' });
    await service.setLocalSubjectReplacement(SCHOOL, { replacedBy: null, expectedVersion: 2 }, context);
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put).toMatchObject({ Item: { localSubjectReplacement: null, version: 3, createdAt: 'a' }, ConditionExpression: 'version = :version', ExpressionAttributeValues: { ':version': 2 } });
    expect(events[0].action).toBe('CURRICULUM_LOCAL_SUBJECT_RESTORED');
  });

  it('refuses a stale expected version before writing', async () => {
    const { service, audit } = make('PABSON', { version: 4 });
    await expect(service.setLocalSubjectReplacement(SCHOOL, { replacedBy: null, expectedVersion: 3 }, context)).rejects.toBeInstanceOf(ConflictException);
    expect(audit.commit).not.toHaveBeenCalled();
  });

  describe('a change to a saved setting without expectedVersion', () => {
    const old = process.env.CORE_FLAGS_JSON;
    afterEach(() => {
      if (old === undefined) delete process.env.CORE_FLAGS_JSON;
      else process.env.CORE_FLAGS_JSON = old;
    });

    it('is a 409 that writes nothing while versionCheck is on', async () => {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { versionCheck: 'on' } });
      const { service, audit } = make('PABSON', { version: 4 });
      await expect(service.setLocalSubjectReplacement(SCHOOL, { replacedBy: null }, context)).rejects.toMatchObject({ status: 409, response: { code: 'VERSION_CONFLICT' } });
      expect(audit.commit).not.toHaveBeenCalled();
    });

    it('still lets the first save through while versionCheck is on, guarded by the row being absent', async () => {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { versionCheck: 'on' } });
      const { service, audit } = make('PABSON');
      await service.setLocalSubjectReplacement(SCHOOL, { replacedBy: { academicSubject: 'english' } }, context);
      expect(audit.commit.mock.calls[0][2][0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    });

    it('is conditioned on the version just read while versionCheck is off', async () => {
      process.env.CORE_FLAGS_JSON = '{}';
      const { service, audit } = make('PABSON', { version: 4 });
      await service.setLocalSubjectReplacement(SCHOOL, { replacedBy: null }, context);
      expect(audit.commit.mock.calls[0][2][0].Put.ExpressionAttributeValues).toEqual({ ':version': 4 });
    });
  });

  it('turns a lost conditional write into a 409', async () => {
    const { service, audit } = make('PABSON');
    audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] }));
    await expect(service.setLocalSubjectReplacement(SCHOOL, { replacedBy: null }, context)).rejects.toMatchObject({ response: { code: 'VERSION_CONFLICT' } });
  });

  it('refuses an archived replacing course, which is closed to future use', async () => {
    const { service, db, audit } = make('PABSON');
    db.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) =>
      (key.startsWith('CURRICULUM_SETTINGS#') ? null : { courseId: COURSE, isActive: true, archived: true }));
    await expect(service.setLocalSubjectReplacement(SCHOOL, { replacedBy: { courseId: COURSE } }, context))
      .rejects.toMatchObject({ response: { code: 'LOCAL_SUBJECT_COURSE_NOT_FOUND', meta: { courseId: COURSE } } });
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('refuses a replacing course that is not an active course of the school', async () => {
    const { service, audit } = make('PABSON');
    await expect(service.setLocalSubjectReplacement(SCHOOL, { replacedBy: { courseId: COURSE } }, context))
      .rejects.toMatchObject({ response: { code: 'LOCAL_SUBJECT_COURSE_NOT_FOUND', meta: { courseId: COURSE } } });
    await expect(service.setLocalSubjectReplacement(SCHOOL, { replacedBy: { courseId: COURSE } }, context)).rejects.toBeInstanceOf(BadRequestException);
    expect(audit.commit).not.toHaveBeenCalled();
  });

  describe('unplaced students (ACAD-2.B10)', () => {
    const YEAR = 'year-1';
    const seed = (h: ReturnType<typeof make>) => {
      (h.db as Record<string, jest.Mock>).queryGSI = jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string, _op: string, filter: string, values: Record<string, unknown>) => {
        if (sk === `ENROLLMENT#${YEAR}#`) return { items: [
          { studentId: 'a', studentName: 'Asha', gradeLevel: '1', status: 'enrolled' },
          { studentId: 'b', gradeLevel: '1', status: 'active' },
          { studentId: 'c', gradeLevel: '1', status: 'withdrawn' },
          { studentId: 'd', studentName: 'Dev', gradeLevel: '2', status: 'enrolled' },
          { studentId: 'e', gradeLevel: '2', status: 'enrolled' },
        ], hasMore: false };
        expect(filter).toBe('academicYearId = :yearId AND isActive = :isActive');
        expect(values).toEqual({ ':yearId': YEAR, ':isActive': true });
        if (sk === 'SECTION#') return { items: [{ sectionId: 's-2' }], hasMore: false };
        if (sk === 'SEC_ENROLL#') return { items: [
          { sectionId: 's-2', studentId: 'e' },
          { sectionId: 's-closed', studentId: 'b' },
        ], hasMore: false };
        return { items: [], hasMore: false };
      });
    };

    it('lists enrolled students per grade with no active section of the year', async () => {
      const h = make('PABSON');
      seed(h);
      const result = await h.service.unplacedStudents(SCHOOL, YEAR, context);
      expect(result).toEqual({
        academicYearId: YEAR,
        grades: [
          { gradeLevel: '1', enrolledCount: 2, unplacedCount: 2, students: [{ studentId: 'a', studentName: 'Asha' }, { studentId: 'b' }] },
          { gradeLevel: '2', enrolledCount: 2, unplacedCount: 1, students: [{ studentId: 'd', studentName: 'Dev' }] },
        ],
      });
    });

    it('counts only the students in the caller\'s data scope', async () => {
      const h = make('PABSON');
      seed(h);
      h.dataScope.resolveScope.mockResolvedValue({ type: 'section', schoolId: SCHOOL, studentIds: ['a'] });
      h.dataScope.filterByStudentScope.mockImplementation((_s: unknown, items: Array<{ studentId: string }>) => items.filter((i) => i.studentId === 'a'));
      const result = await h.service.unplacedStudents(SCHOOL, YEAR, context);
      expect(h.dataScope.resolveScope).toHaveBeenCalledWith('u1', SCHOOL, context);
      expect(result.grades).toEqual([{ gradeLevel: '1', enrolledCount: 1, unplacedCount: 1, students: [{ studentId: 'a', studentName: 'Asha' }] }]);
    });
  });
});
