/**
 * ExamsService spec — GB2.5 getExamPattern + ELS.1 grade-level allowlist.
 *
 * Covers:
 *   - GB2.5 getExamPattern: archetype-driven examPattern + fallbacks
 *   - ELS.1 createExam: gradeLevels[] ⊆ school.enabledGradeLevels
 *
 * Uses the REAL getArchetypeDefaults('PABSON').examPattern.
 */

import { describe, expect, it, jest } from '@jest/globals';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ExamsService } from './exams.service';
import { examPatternKeySchema, examStatusTransitionSchema, getArchetypeDefaults } from '@aibrains/shared-types';
import { RequestContext } from '../common/entities/base.entity';

const ctx: RequestContext = {
  userId: 'user-uuid',
  tenantId: '11111111-1111-1111-1111-111111111111',
  email: 'op@example.com',
  role: 'TenantAdmin',
  jwtToken: 'jwt',
};

function makeService(getArchetype: () => Promise<any>) {
  const reader = { getArchetype: jest.fn(getArchetype) } as any;
  return new ExamsService({} as any, {} as any, {} as any, reader);
}

const FULL_ENUM = [...examPatternKeySchema.options];

describe('ExamsService.getExamPattern (GB2.5)', () => {
  it('returns the PABSON examPattern for a PABSON tenant', async () => {
    const service = makeService(async () => 'PABSON');
    const result = await service.getExamPattern(ctx);
    expect(result.archetype).toBe('PABSON');
    expect(result.examPattern).toEqual(getArchetypeDefaults('PABSON').examPattern);
  });

  it('falls back to the full enum when the tenant has no archetype', async () => {
    const service = makeService(async () => undefined);
    const result = await service.getExamPattern(ctx);
    expect(result.archetype).toBeNull();
    expect(result.examPattern).toEqual(FULL_ENUM);
  });

  it('falls back to the full enum when the archetype is unknown (getArchetypeDefaults throws)', async () => {
    const service = makeService(async () => 'NOT_REAL');
    const result = await service.getExamPattern(ctx);
    expect(result.archetype).toBeNull();
    expect(result.examPattern).toEqual(FULL_ENUM);
  });

  it('falls back to the full enum when metadata lookup fails', async () => {
    const service = makeService(async () => {
      throw new Error('METADATA not found');
    });
    const result = await service.getExamPattern(ctx);
    expect(result.archetype).toBeNull();
    expect(result.examPattern).toEqual(FULL_ENUM);
  });
});

// ============================================================================
// ELS.1 — createExam gradeLevels[] ⊆ school.enabledGradeLevels
// ============================================================================

describe('ExamsService.createExam — ELS.1 grade-level allowlist', () => {
  const SCHOOL_ID = '11111111-1111-1111-1111-111111111111';
  const AY_ID = '22222222-2222-2222-2222-222222222222';
  const TERM_ID = '33333333-3333-3333-3333-333333333333';

  function makeCreateService(
    school: { enabledGradeLevels?: string[] } | null,
    options: { schoolFetchThrows?: any } = {},
  ) {
    const dynamoDBClient = {
      getClient: jest.fn(async () => ({}) as any),
      putItem: jest.fn(async () => undefined),
    } as any;
    const eventsService = {
      publishExamCreated: jest.fn(async () => undefined),
    } as any;
    const identityClient = {
      getSchool: jest.fn(async () => {
        if (options.schoolFetchThrows) throw options.schoolFetchThrows;
        if (!school) {
          const err: any = new Error('404 Not Found');
          err.response = { status: 404 };
          throw err;
        }
        return school;
      }),
      validateSchoolExists: jest.fn(async () => school !== null),
    } as any;
    const reader = {
      getArchetype: jest.fn(async () => 'PABSON'),
    } as any;
    return {
      service: new ExamsService(dynamoDBClient, eventsService, identityClient, reader),
      mocks: { dynamoDBClient, eventsService, identityClient, reader },
    };
  }

  const baseDto = {
    examName: 'First Term Exam · Grade 2',
    schoolId: SCHOOL_ID,
    academicYearId: AY_ID,
    termId: TERM_ID,
    examType: 'terminal' as const,
    gradeLevels: ['2'],
    startDate: '2026-06-01',
    endDate: '2026-06-15',
  };

  it('accepts when every entry in gradeLevels is in school.enabledGradeLevels', async () => {
    const { service, mocks } = makeCreateService({
      enabledGradeLevels: ['ECD', 'PPC', '1', '2', '3'],
    });
    const result = await service.createExam(baseDto, ctx);
    expect(result.examName).toBe('First Term Exam · Grade 2');
    expect(mocks.dynamoDBClient.putItem).toHaveBeenCalledTimes(1);
  });

  it('accepts a grade-split exam ["9","10"] when both are enabled', async () => {
    const { service } = makeCreateService({
      enabledGradeLevels: ['8', '9', '10'],
    });
    await expect(
      service.createExam({ ...baseDto, gradeLevels: ['9', '10'] }, ctx),
    ).resolves.toBeDefined();
  });

  it('rejects when any entry is missing from school.enabledGradeLevels', async () => {
    const { service } = makeCreateService({
      enabledGradeLevels: ['1', '2', '3'],
    });
    await expect(
      service.createExam({ ...baseDto, gradeLevels: ['2', '10'] }, ctx),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('error payload names the offending grade and shows the allowed set', async () => {
    const { service } = makeCreateService({
      enabledGradeLevels: ['1', '2'],
    });
    try {
      await service.createExam({ ...baseDto, gradeLevels: ['7'] }, ctx);
      throw new Error('expected BadRequestException');
    } catch (err: any) {
      expect(err).toBeInstanceOf(BadRequestException);
      const body = err.getResponse();
      expect(body.errorCode).toBe('EXAM_GRADE_LEVEL_NOT_ENABLED');
      expect(body.invalidGradeLevels).toEqual(['7']);
      expect(body.schoolEnabledGradeLevels).toEqual(['1', '2']);
    }
  });

  it('back-compat: when school has no enabledGradeLevels, allowlist check is skipped', async () => {
    const { service } = makeCreateService({ enabledGradeLevels: undefined });
    await expect(
      service.createExam({ ...baseDto, gradeLevels: ['anything'] }, ctx),
    ).resolves.toBeDefined();
  });

  it('throws NotFoundException when the school 404s', async () => {
    const { service } = makeCreateService(null);
    await expect(service.createExam(baseDto, ctx)).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ============================================================================
// Tombstone gate (A1) + active-only list default (A2) + GSI1SK recompute (S4)
// ============================================================================

const ACTIVE_EXAM = {
  examId: 'e1',
  schoolId: 's1',
  tenantId: ctx.tenantId,
  examName: 'Old Name',
  academicYearId: 'ay-1',
  termId: 'term-1',
  examType: 'final',
  startDate: '2026-01-01',
  endDate: '2026-06-01',
  status: 'draft',
  description: '',
  isActive: true,
  version: 3,
  createdAt: 'x',
  updatedAt: 'x',
  createdBy: 'u',
  updatedBy: 'u',
};
const TOMBSTONED_EXAM = { ...ACTIVE_EXAM, isActive: false };

function makeServiceWith(ddb: any, events: any = {}, audit?: any) {
  return new ExamsService(
    ddb,
    {
      publishExamUpdated: jest.fn(async () => undefined),
      publishExamStatusTransitioned: jest.fn(async () => undefined),
      ...events,
    } as any,
    { getTenantTimezone: jest.fn(async () => 'Asia/Kathmandu') } as any,
    { getArchetype: jest.fn(async () => 'PABSON') } as any,
    audit,
  );
}

describe('ExamsService tombstone gate (A1)', () => {
  it.each([
    ['refuses to delete an exam with a mark', [{ isActive: true }], false],
    ['deletes an exam whose only mark was deleted', [{ isActive: false }], true],
  ])('%s', async (_name, marks, deletes) => {
    const updateItem = jest.fn(async () => ({}));
    const queryGSI = jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => ({ items: sk === 'exam-score#e1#' ? marks : [] }));
    const service = makeServiceWith(
      { getClient: jest.fn(async () => ({})), getItem: jest.fn(async () => ({ examId: 'e1', schoolId: 's1', status: 'scheduled' })), queryGSI, updateItem },
      { publishExamDeleted: jest.fn(async () => undefined) },
    );
    const call = service.deleteExam('e1', 's1', { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as never);
    if (deletes) await call;
    else await expect(call).rejects.toMatchObject({ response: { errorCode: 'EXAM_HAS_MARKS' } });
    expect(updateItem).toHaveBeenCalledTimes(deletes ? 1 : 0);
  });

  it('updateExam rejects a soft-deleted exam with EXAM_TOMBSTONED and writes nothing', async () => {
    const updateItem = jest.fn();
    const service = makeServiceWith({
      getClient: jest.fn(async () => ({})),
      getItem: jest.fn(async () => TOMBSTONED_EXAM),
      updateItem,
    });
    const err: any = await service
      .updateExam('e1', 's1', { examName: 'New Name' } as any, ctx)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ errorCode: 'EXAM_TOMBSTONED' });
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('transitionStatus rejects a soft-deleted exam with EXAM_TOMBSTONED and writes nothing', async () => {
    const updateItem = jest.fn();
    const service = makeServiceWith({
      getClient: jest.fn(async () => ({})),
      getItem: jest.fn(async () => TOMBSTONED_EXAM),
      updateItem,
    });
    const err: any = await service
      .transitionStatus('e1', 's1', { targetStatus: 'scheduled' } as any, ctx)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ errorCode: 'EXAM_TOMBSTONED' });
    expect(updateItem).not.toHaveBeenCalled();
  });
});

describe('ExamsService.listExams active-only default (A2)', () => {
  function captureListFilter(filters?: { isActive?: boolean }) {
    const queryGSI = jest.fn(async () => ({ items: [], lastEvaluatedKey: undefined, hasMore: false }));
    const service = makeServiceWith({ getClient: jest.fn(async () => ({})), queryGSI });
    return { queryGSI, run: () => service.listExams('s1', ctx, 50, undefined, filters) };
  }

  it('defaults to isActive=true when the caller does not specify it', async () => {
    const { queryGSI, run } = captureListFilter(undefined);
    await run();
    const [, , , , , filterExpr, exprValues] = queryGSI.mock.calls[0] as any[];
    expect(filterExpr).toContain('isActive = :isActive');
    expect(exprValues[':isActive']).toBe(true);
  });

  it('honors an explicit isActive=false (admin show-deleted view)', async () => {
    const { queryGSI, run } = captureListFilter({ isActive: false });
    await run();
    const [, , , , , , exprValues] = queryGSI.mock.calls[0] as any[];
    expect(exprValues[':isActive']).toBe(false);
  });
});

describe('ExamsService.listExams small pages (#1914)', () => {
  const key = (n: number) => Buffer.from(JSON.stringify({ k: n })).toString('base64');
  const exam = (id: string) => ({ ...ACTIVE_EXAM, examId: id });

  it('keeps reading past rows the filter drops until the page is full', async () => {
    const queryGSI = jest
      .fn<any>()
      .mockResolvedValueOnce({ items: [], lastEvaluatedKey: key(1), hasMore: true })
      .mockResolvedValueOnce({ items: [], lastEvaluatedKey: key(2), hasMore: true })
      .mockResolvedValueOnce({ items: [exam('e3')], lastEvaluatedKey: key(3), hasMore: true });
    const service = makeServiceWith({ getClient: jest.fn(async () => ({})), queryGSI });
    const r = await service.listExams('s1', ctx, 1);
    expect(r.items.map((e: any) => e.examId)).toEqual(['e3']);
    expect(r.hasMore).toBe(true);
    expect(r.lastEvaluatedKey).toBe(key(3));
    expect(queryGSI.mock.calls.filter((c: any[]) => c[3] === 'exam#')).toHaveLength(3);
    expect((queryGSI.mock.calls[1] as any[])[10]).toEqual({ k: 1 });
  });

  it('asks only for what is still missing and stops at the end of the partition', async () => {
    const queryGSI = jest
      .fn<any>()
      .mockResolvedValueOnce({ items: [exam('a')], lastEvaluatedKey: key(1), hasMore: true })
      .mockResolvedValueOnce({ items: [exam('b')], lastEvaluatedKey: undefined, hasMore: false });
    const service = makeServiceWith({ getClient: jest.fn(async () => ({})), queryGSI });
    const r = await service.listExams('s1', ctx, 5);
    expect(r.items).toHaveLength(2);
    expect(r.hasMore).toBe(false);
    expect((queryGSI.mock.calls[1] as any[])[8]).toBe(4);
  });
});

describe('ExamsService.listExams hides drafts from non-staff (#1923)', () => {
  const run = async (role: string, allowed: boolean) => {
    const queryGSI = jest.fn<any>(async () => ({ items: [], lastEvaluatedKey: undefined, hasMore: false }));
    const checkPermission = jest.fn<any>(async () => ({ allowed }));
    const service = new ExamsService(
      { getClient: jest.fn(async () => ({})), queryGSI } as any,
      {} as any,
      { getTenantTimezone: jest.fn(async () => 'Asia/Kathmandu'), checkPermission } as any,
      { getArchetype: jest.fn(async () => 'PABSON') } as any,
    );
    await service.listExams('s1', { ...ctx, role } as any, 50);
    const c = queryGSI.mock.calls[0] as any[];
    return { checkPermission, filter: c[5] as string, values: c[6], names: c[7] };
  };

  it('adds the draft exclusion to the query filter for a caller without exams:create', async () => {
    const r = await run('Teacher', false);
    expect(r.filter).toContain('#status <> :draftStatus');
    expect(r.values[':draftStatus']).toBe('draft');
    expect(r.names).toEqual({ '#status': 'status' });
    expect(r.checkPermission).toHaveBeenCalledWith('user-uuid', 'exams', 'create', 's1', expect.anything());
  });

  it('leaves drafts in for exam staff and TenantAdmin', async () => {
    const staff = await run('Principal', true);
    expect(staff.filter).not.toContain(':draftStatus');
    const admin = await run('TenantAdmin', false);
    expect(admin.filter).not.toContain(':draftStatus');
    expect(admin.checkPermission).not.toHaveBeenCalled();
  });

  it('keeps filling a small page past drafts the query drops (#1914)', async () => {
    const key = (n: number) => Buffer.from(JSON.stringify({ k: n })).toString('base64');
    const queryGSI = jest.fn<any>()
      .mockResolvedValueOnce({ items: [], lastEvaluatedKey: key(1), hasMore: true })
      .mockResolvedValueOnce({ items: [{ ...ACTIVE_EXAM, examId: 'live' }], lastEvaluatedKey: key(2), hasMore: true });
    const service = new ExamsService(
      { getClient: jest.fn(async () => ({})), queryGSI } as any, {} as any,
      { getTenantTimezone: jest.fn(async () => 'Asia/Kathmandu'), checkPermission: jest.fn(async () => ({ allowed: false })) } as any,
      { getArchetype: jest.fn(async () => 'PABSON') } as any,
    );
    const r = await service.listExams('s1', ctx, 1);
    expect(r.items.map((e: any) => e.examId)).toEqual(['live']);
  });
});

describe('ExamsService grading policy on the exam (#1928)', () => {
  const SCHOOL_ID = '11111111-1111-1111-1111-111111111111';
  const POLICY = '44444444-4444-4444-4444-444444444444';
  const baseDto = {
    examName: 'Terminal', schoolId: SCHOOL_ID, academicYearId: '22222222-2222-2222-2222-222222222222',
    termId: '33333333-3333-3333-3333-333333333333', examType: 'terminal' as const, gradeLevels: ['2'],
    startDate: '2026-06-01', endDate: '2026-06-15',
  };
  const build = (policy: any, existing: any = { ...ACTIVE_EXAM, status: 'draft', version: 1 }) => {
    const putItem = jest.fn(async () => undefined);
    const updateItem = jest.fn<any>(async () => ({ ...existing }));
    const dynamoDBClient = {
      getClient: jest.fn(async () => ({})),
      putItem,
      updateItem,
      getItem: jest.fn(async (_c: any, _t: string, key: string) => (key.startsWith('GRADEPOLICY#') ? policy : existing)),
    } as any;
    const service = new ExamsService(
      dynamoDBClient,
      { publishExamCreated: jest.fn(async () => undefined), publishExamUpdated: jest.fn(async () => undefined) } as any,
      { getSchool: jest.fn(async () => ({ enabledGradeLevels: ['1', '2'] })), validateSchoolExists: jest.fn(async () => true) } as any,
      { getArchetype: jest.fn(async () => 'PABSON') } as any,
    );
    return { service, putItem, updateItem };
  };

  it('create stores an active policy of the school on the exam', async () => {
    const { service, putItem } = build({ policyId: POLICY, isActive: true });
    const out = await service.createExam({ ...baseDto, gradingPolicyId: POLICY }, ctx);
    expect((putItem.mock.calls[0] as any[])[1].gradingPolicyId).toBe(POLICY);
    expect(out.gradingPolicyId).toBe(POLICY);
  });

  it('create refuses a policy that is missing (another school) or inactive', async () => {
    for (const policy of [null, { policyId: POLICY, isActive: false }]) {
      const { service, putItem } = build(policy);
      await expect(service.createExam({ ...baseDto, gradingPolicyId: POLICY }, ctx))
        .rejects.toMatchObject({ response: { errorCode: 'EXAM_GRADING_POLICY_INVALID' } });
      expect(putItem).not.toHaveBeenCalled();
    }
  });

  it('create without a policy is unchanged (no gradingPolicyId stored)', async () => {
    const { service, putItem } = build(null);
    await service.createExam(baseDto, ctx);
    expect((putItem.mock.calls[0] as any[])[1]).not.toHaveProperty('gradingPolicyId');
  });

  it('update sets it in draft and scheduled, refuses it once in progress or later', async () => {
    for (const status of ['draft', 'scheduled']) {
      const { service, updateItem } = build({ policyId: POLICY, isActive: true }, { ...ACTIVE_EXAM, status, version: 1 });
      await service.updateExam('e1', 's1', { gradingPolicyId: POLICY } as any, ctx);
      expect(JSON.stringify(updateItem.mock.calls[0])).toContain('gradingPolicyId = :gradingPolicyId');
    }
    for (const status of ['in_progress', 'closed', 'published']) {
      const { service, updateItem } = build({ policyId: POLICY, isActive: true }, { ...ACTIVE_EXAM, status, version: 1 });
      await expect(service.updateExam('e1', 's1', { gradingPolicyId: POLICY } as any, ctx))
        .rejects.toMatchObject({ response: { errorCode: 'EXAM_LOCKED' } });
      expect(updateItem).not.toHaveBeenCalled();
    }
  });

  it('update refuses a policy that is not an active policy of the school, and null clears it', async () => {
    const bad = build(null);
    await expect(bad.service.updateExam('e1', 's1', { gradingPolicyId: POLICY } as any, ctx))
      .rejects.toMatchObject({ response: { errorCode: 'EXAM_GRADING_POLICY_INVALID' } });
    const clear = build(null, { ...ACTIVE_EXAM, status: 'draft', gradingPolicyId: POLICY, version: 1 });
    await clear.service.updateExam('e1', 's1', { gradingPolicyId: null } as any, ctx);
    expect(JSON.stringify(clear.updateItem.mock.calls[0])).toContain('gradingPolicyId = :gradingPolicyId');
  });

  it('an unchanged policy on a locked exam does not 409 (idempotent PATCH)', async () => {
    const { service } = build({ policyId: POLICY, isActive: true }, { ...ACTIVE_EXAM, status: 'closed', gradingPolicyId: POLICY, version: 1 });
    await expect(service.updateExam('e1', 's1', { gradingPolicyId: POLICY } as any, ctx)).resolves.toBeDefined();
  });
});

describe('ExamsService.getExam draft guard (#1927)', () => {
  const build = (status: string, allowed: boolean) => {
    const checkPermission = jest.fn<any>(async () => ({ allowed }));
    const service = new ExamsService(
      { getClient: jest.fn(async () => ({})), getItem: jest.fn(async () => ({ ...ACTIVE_EXAM, status })) } as any,
      {} as any,
      { getTenantTimezone: jest.fn(async () => 'Asia/Kathmandu'), checkPermission } as any,
      { getArchetype: jest.fn(async () => 'PABSON') } as any,
    );
    return { service, checkPermission };
  };

  it('404s a draft for a caller without exams:create', async () => {
    const { service } = build('draft', false);
    await expect(service.getExam('e1', 's1', { ...ctx, role: 'Teacher' } as any)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns a draft to exam staff and to TenantAdmin without a permission lookup', async () => {
    expect((await build('draft', true).service.getExam('e1', 's1', { ...ctx, role: 'Principal' } as any)).examId).toBe('e1');
    const admin = build('draft', false);
    await expect(admin.service.getExam('e1', 's1', { ...ctx, role: 'TenantAdmin' } as any)).resolves.toBeDefined();
    expect(admin.checkPermission).not.toHaveBeenCalled();
  });

  it('returns a scheduled exam to anyone without a permission lookup', async () => {
    const t = build('scheduled', false);
    await expect(t.service.getExam('e1', 's1', { ...ctx, role: 'Teacher' } as any)).resolves.toBeDefined();
    expect(t.checkPermission).not.toHaveBeenCalled();
  });
});

describe('ExamsService.updateExam GSI1SK recompute on rename (S4)', () => {
  it('recomputes gsi1sk from the new examName so list-by-name is not stale', async () => {
    const updateItem = jest.fn(async () => ACTIVE_EXAM);
    const service = makeServiceWith({
      getClient: jest.fn(async () => ({})),
      getItem: jest.fn(async () => ACTIVE_EXAM),
      updateItem,
    });
    await service.updateExam('e1', 's1', { examName: 'New Name' } as any, ctx);
    const [, , , updateExpr, exprValues] = updateItem.mock.calls[0] as any[];
    expect(updateExpr).toContain('gsi1sk = :gsi1sk');
    expect(exprValues[':gsi1sk']).toBe(
      `exam#${ACTIVE_EXAM.academicYearId}#${ACTIVE_EXAM.termId}#NEW NAME`,
    );
  });
});

describe('ExamsService.transitionStatus result-generation backbone (P1c)', () => {
  const IN_PROGRESS_EXAM = { ...ACTIVE_EXAM, status: 'in_progress' as const };

  it('closing an exam sets resultGenerationStatus = pending', async () => {
    const updateItem = jest.fn(async () => ({ ...IN_PROGRESS_EXAM, status: 'closed' }));
    const service = makeServiceWith({
      getClient: jest.fn(async () => ({})),
      getItem: jest.fn(async () => IN_PROGRESS_EXAM),
      updateItem,
    });
    await service.transitionStatus('e1', 's1', { targetStatus: 'closed' } as any, ctx);
    const [, , , updateExpr, exprValues] = updateItem.mock.calls[0] as any[];
    expect(updateExpr).toContain('resultGenerationStatus = :rgs');
    expect(exprValues[':rgs']).toBe('pending');
  });

  it('a non-closing transition leaves resultGenerationStatus untouched', async () => {
    const updateItem = jest.fn(async () => ({ ...ACTIVE_EXAM, status: 'scheduled' }));
    const service = makeServiceWith({
      getClient: jest.fn(async () => ({})),
      getItem: jest.fn(async () => ACTIVE_EXAM), // draft → scheduled
      updateItem,
    });
    await service.transitionStatus('e1', 's1', { targetStatus: 'scheduled' } as any, ctx);
    const [, , , updateExpr, exprValues] = updateItem.mock.calls[0] as any[];
    expect(updateExpr).not.toContain('resultGenerationStatus');
    expect(exprValues[':rgs']).toBeUndefined();
  });
});

describe('ExamsService.transitionStatus close and publish guards (EXM-1, EXM-2)', () => {
  const FUTURE_END = { ...ACTIVE_EXAM, status: 'in_progress' as const, endDate: '2999-01-01' };
  const CLOSED = { ...ACTIVE_EXAM, status: 'closed' as const };
  const card = (classTeacherRemark: string | null, conduct: string | null, isActive = true) => ({ classTeacherRemark, conduct, isActive });

  it('refuses to close before endDate without an overrideReason, and writes nothing', async () => {
    const updateItem = jest.fn();
    const service = makeServiceWith({ getClient: jest.fn(async () => ({})), getItem: jest.fn(async () => FUTURE_END), updateItem });
    await expect(service.transitionStatus('e1', 's1', { targetStatus: 'closed' } as any, ctx)).rejects.toMatchObject({
      response: { errorCode: 'EXAM_CLOSE_BEFORE_END_DATE', endDate: '2999-01-01' },
    });
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('closes early with an overrideReason in one transaction with an audit row', async () => {
    const updateItem = jest.fn();
    const commit = jest.fn(async () => 'committed');
    const getItem = jest.fn<any>().mockResolvedValueOnce(FUTURE_END).mockResolvedValueOnce({ ...FUTURE_END, status: 'closed' });
    const service = makeServiceWith({ getClient: jest.fn(async () => ({})), getItem, updateItem, getTableName: () => 'tbl' }, {}, { commit });
    const out = await service.transitionStatus('e1', 's1', { targetStatus: 'closed', overrideReason: 'Board moved the last paper' } as any, ctx);
    expect(out.status).toBe('closed');
    expect(updateItem).not.toHaveBeenCalled();
    const [, , items, events] = commit.mock.calls[0] as any[];
    expect(items[0].Update.ExpressionAttributeValues[':rgs']).toBe('pending');
    expect(events[0]).toMatchObject({ action: 'EXAM_CLOSED_EARLY', target: { type: 'exam' }, reason: 'Board moved the last paper' });
  });

  it('closes on or after endDate without a reason or an audit row', async () => {
    const updateItem = jest.fn(async () => ({ ...ACTIVE_EXAM, status: 'closed' }));
    const commit = jest.fn();
    const service = makeServiceWith({ getClient: jest.fn(async () => ({})), getItem: jest.fn(async () => ({ ...ACTIVE_EXAM, status: 'in_progress' })), updateItem }, {}, { commit });
    await service.transitionStatus('e1', 's1', { targetStatus: 'closed' } as any, ctx);
    expect(updateItem).toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it('refuses to publish while live result cards lack a remark or conduct', async () => {
    const updateItem = jest.fn();
    const queryGSI = jest.fn(async () => ({ items: [card('Good', 'A'), card(null, 'A'), card('Fine', ' '), card(null, null, false)], hasMore: false }));
    const service = makeServiceWith({ getClient: jest.fn(async () => ({})), getItem: jest.fn(async () => CLOSED), updateItem, queryGSI });
    await expect(service.transitionStatus('e1', 's1', { targetStatus: 'published' } as any, ctx)).rejects.toMatchObject({
      response: { errorCode: 'EXAM_PUBLISH_INCOMPLETE_REMARKS', missingRemarksCount: 2 },
    });
    expect((queryGSI.mock.calls[0] as any[]).slice(1, 4)).toEqual(['GSI3', 'exam#e1', 'result-card#']);
    expect(updateItem).not.toHaveBeenCalled();
  });

  it.each([['open', 'RESULT_RUN_OPEN'], ['held', 'RESULTS_HELD']])('refuses to publish the exam while its report card run is %s', async (state, errorCode) => {
    const updateItem = jest.fn();
    const getItem = jest.fn(async (_c: unknown, _t: unknown, key: string) => (key.startsWith('RESULT_PUBLISH_RUN#') ? { state } : CLOSED));
    const service = makeServiceWith({ getClient: jest.fn(async () => ({})), getItem, updateItem, queryGSI: jest.fn() });
    await expect(service.transitionStatus('e1', 's1', { targetStatus: 'published', acknowledgeIncompleteRemarks: true } as any, ctx)).rejects.toMatchObject({ response: { errorCode } });
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('publishes with acknowledgeIncompleteRemarks without counting cards', async () => {
    const updateItem = jest.fn(async () => ({ ...CLOSED, status: 'published' }));
    const queryGSI = jest.fn();
    const service = makeServiceWith({ getClient: jest.fn(async () => ({})), getItem: jest.fn(async () => CLOSED), updateItem, queryGSI });
    await service.transitionStatus('e1', 's1', { targetStatus: 'published', acknowledgeIncompleteRemarks: true } as any, ctx);
    expect(queryGSI).not.toHaveBeenCalled();
    expect(updateItem).toHaveBeenCalled();
  });

  it('publishes when every live card has a remark and conduct', async () => {
    const updateItem = jest.fn(async () => ({ ...CLOSED, status: 'published' }));
    const queryGSI = jest.fn(async () => ({ items: [card('Good', 'A'), card(null, null, false)], hasMore: false }));
    const service = makeServiceWith({ getClient: jest.fn(async () => ({})), getItem: jest.fn(async () => CLOSED), updateItem, queryGSI });
    await service.transitionStatus('e1', 's1', { targetStatus: 'published' } as any, ctx);
    expect(updateItem).toHaveBeenCalled();
  });

  it('the transition schema wants an overrideReason of 10+ characters', () => {
    expect(examStatusTransitionSchema.safeParse({ targetStatus: 'closed', overrideReason: 'too short' }).success).toBe(false);
    expect(examStatusTransitionSchema.safeParse({ targetStatus: 'closed', overrideReason: 'long enough reason' }).success).toBe(true);
  });
});

describe('ExamsService CF-04 — exam dates must fall inside their grading period', () => {
  const SCHOOL_ID = '11111111-1111-1111-1111-111111111111';
  const AY_ID = '22222222-2222-2222-2222-222222222222';
  const TERM_ID = '33333333-3333-3333-3333-333333333333';
  const TERM = {
    termId: TERM_ID,
    name: 'First Term',
    startDate: '2026-04-14',
    endDate: '2026-07-15',
    isActive: true,
  };

  function makeBoundsService(periods = [TERM]) {
    const dynamoDBClient = {
      getClient: jest.fn(async () => ({}) as any),
      getItem: jest.fn(async () => ({
        ...ACTIVE_EXAM,
        schoolId: SCHOOL_ID,
        academicYearId: AY_ID,
        termId: TERM_ID,
        startDate: '2026-06-01',
        endDate: '2026-06-10',
      })),
      putItem: jest.fn(async () => undefined),
      updateItem: jest.fn(async () => ({
        ...ACTIVE_EXAM,
        schoolId: SCHOOL_ID,
        academicYearId: AY_ID,
        termId: TERM_ID,
      })),
    } as any;
    const eventsService = {
      publishExamCreated: jest.fn(async () => undefined),
      publishExamUpdated: jest.fn(async () => undefined),
    } as any;
    const identityClient = {
      getSchool: jest.fn(async () => ({ enabledGradeLevels: ['1', '2', '3'] })),
      getGradingPeriods: jest.fn(async () => periods),
    } as any;
    const reader = { getArchetype: jest.fn(async () => 'PABSON') } as any;
    return {
      service: new ExamsService(dynamoDBClient, eventsService, identityClient, reader),
      dynamoDBClient,
    };
  }

  it('rejects createExam with EXAM_DATES_OUT_OF_TERM_RANGE when startDate precedes term startDate', async () => {
    const { service, dynamoDBClient } = makeBoundsService();
    await expect(
      service.createExam(
        {
          examName: 'First Term Exam',
          schoolId: SCHOOL_ID,
          academicYearId: AY_ID,
          termId: TERM_ID,
          examType: 'terminal',
          gradeLevels: ['2'],
          startDate: '2026-04-10',
          endDate: '2026-04-20',
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'EXAM_DATES_OUT_OF_TERM_RANGE',
        errorCode: 'EXAM_DATES_OUT_OF_TERM_RANGE',
      }),
    });
    expect(dynamoDBClient.putItem).not.toHaveBeenCalled();
  });

  it('rejects createExam when endDate exceeds term endDate and accepts dates inside term range', async () => {
    const { service, dynamoDBClient } = makeBoundsService();
    await expect(
      service.createExam(
        {
          examName: 'First Term Exam',
          schoolId: SCHOOL_ID,
          academicYearId: AY_ID,
          termId: TERM_ID,
          examType: 'terminal',
          gradeLevels: ['2'],
          startDate: '2026-07-10',
          endDate: '2026-07-20',
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'EXAM_DATES_OUT_OF_TERM_RANGE' }),
    });

    await service.createExam(
      {
        examName: 'First Term Exam',
        schoolId: SCHOOL_ID,
        academicYearId: AY_ID,
        termId: TERM_ID,
        examType: 'terminal',
        gradeLevels: ['2'],
        startDate: '2026-06-01',
        endDate: '2026-06-15',
      },
      ctx,
    );
    expect(dynamoDBClient.putItem).toHaveBeenCalledTimes(1);
  });

  it('rejects updateExam moving endDate outside the term range', async () => {
    const { service, dynamoDBClient } = makeBoundsService();
    await expect(
      service.updateExam('e1', SCHOOL_ID, { endDate: '2026-07-25' } as any, ctx),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'EXAM_DATES_OUT_OF_TERM_RANGE' }),
    });
    expect(dynamoDBClient.updateItem).not.toHaveBeenCalled();
  });

  it('rejects unknown or inactive termId with 400 INVALID_GRADING_PERIOD (Item 9)', async () => {
    const { service, dynamoDBClient } = makeBoundsService();

    await expect(
      service.createExam(
        {
          examName: 'Ghost Term Exam',
          schoolId: SCHOOL_ID,
          academicYearId: AY_ID,
          termId: 'term-does-not-exist',
          examType: 'terminal',
          gradeLevels: ['2'],
          startDate: '2026-06-01',
          endDate: '2026-06-15',
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'INVALID_GRADING_PERIOD' }),
    });
    expect(dynamoDBClient.putItem).not.toHaveBeenCalled();

    // Inactive termId is also rejected
    const { service: inactiveSvc } = makeBoundsService();
    (inactiveSvc as any).identityClient.getGradingPeriods.mockResolvedValue([
      { termId: TERM_ID, name: 'Soft Deleted Term', startDate: '2026-04-14', endDate: '2026-07-15', isActive: false },
    ]);
    await expect(
      inactiveSvc.updateExam('e1', SCHOOL_ID, { endDate: '2026-06-15' } as any, ctx),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'INVALID_GRADING_PERIOD' }),
    });
  });
});


describe('ExamsService.transitionStatus missing marks guard (#1869)', () => {
  const IN_PROGRESS = { ...ACTIVE_EXAM, status: 'in_progress' as const };
  const build = (marksLeft: number | null, updateItem: any) => new ExamsService(
    { getClient: jest.fn(async () => ({})), getItem: jest.fn(async () => IN_PROGRESS), updateItem } as any,
    { publishExamStatusTransitioned: jest.fn(async () => undefined) } as any,
    { getTenantTimezone: jest.fn(async () => 'Asia/Kathmandu') } as any,
    { getArchetype: jest.fn(async () => 'PABSON') } as any,
    undefined,
    { schoolMarksLeft: jest.fn(async () => marksLeft) } as any,
  );

  it('refuses to close while marks are missing and writes nothing', async () => {
    const updateItem = jest.fn();
    await expect(build(247, updateItem).transitionStatus('e1', 's1', { targetStatus: 'closed' } as any, ctx)).rejects.toMatchObject({
      response: { errorCode: 'EXAM_MARKS_MISSING', marksLeft: 247 },
    });
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('closes when acknowledged, when nothing is missing, or when the caller sees only part of the school', async () => {
    for (const [left, dto] of [[247, { acknowledgeMissingMarks: true }], [0, {}], [null, {}]] as const) {
      const updateItem = jest.fn(async () => ({ ...IN_PROGRESS, status: 'closed' }));
      await build(left, updateItem).transitionStatus('e1', 's1', { targetStatus: 'closed', ...dto } as any, ctx);
      expect(updateItem).toHaveBeenCalled();
    }
  });
});

describe('ExamsService setup warnings (#1869)', () => {
  const PEER = { examId: 'e2', examName: 'Dup', startDate: '2030-01-01', endDate: '2030-01-02', gradeLevels: ['1'] };

  function updateService(queryGSI: jest.Mock) {
    const updateItem = jest.fn(async (..._args: any[]) => ({ ...ACTIVE_EXAM, examName: 'Dup' }));
    const service = makeServiceWith({
      getClient: jest.fn(async () => ({})),
      getItem: jest.fn(async () => ACTIVE_EXAM),
      updateItem,
      queryGSI,
    });
    return { service, queryGSI };
  }

  it('create returns warnings when a peer in the year has the same name, reading only the exam index', async () => {
    const queryGSI = jest.fn(async (..._args: any[]) => ({ items: [PEER], hasMore: false }));
    const school = { enabledGradeLevels: ['2'] };
    const service = new ExamsService(
      { getClient: jest.fn(async () => ({})), putItem: jest.fn(async () => undefined), queryGSI } as any,
      { publishExamCreated: jest.fn(async () => undefined) } as any,
      { getSchool: jest.fn(async () => school), validateSchoolExists: jest.fn(async () => true) } as any,
      { getArchetype: jest.fn(async () => 'PABSON') } as any,
    );
    const out = await service.createExam(
      {
        examName: 'dup',
        schoolId: '11111111-1111-1111-1111-111111111111',
        academicYearId: 'ay-1',
        termId: 'term-1',
        examType: 'terminal',
        gradeLevels: ['2'],
        startDate: '2026-06-01',
        endDate: '2026-06-15',
      } as any,
      ctx,
    );
    expect(out.warnings?.map((w) => w.code)).toEqual(['EXAM_NAME_DUPLICATE']);
    expect(queryGSI).toHaveBeenCalledTimes(1);
    expect(queryGSI.mock.calls[0][1]).toBe('GSI1');
  });

  it('update with a rename returns the duplicate-name warning', async () => {
    const { service } = updateService(jest.fn(async () => ({ items: [PEER], hasMore: false })));
    const out = await service.updateExam('e1', 's1', { examName: 'Dup' } as any, ctx);
    expect(out.warnings?.map((w) => w.code)).toEqual(['EXAM_NAME_DUPLICATE']);
  });

  it('a rejected lookup still returns the exam with no warnings', async () => {
    const { service } = updateService(jest.fn(async () => { throw new Error('ddb down'); }));
    const out = await service.updateExam('e1', 's1', { examName: 'Dup' } as any, ctx);
    expect(out.examId).toBe('e1');
    expect(out.warnings).toBeUndefined();
  });

  it('update that changes only the description does no lookup', async () => {
    const { service, queryGSI } = updateService(jest.fn(async () => ({ items: [PEER], hasMore: false })));
    const out = await service.updateExam('e1', 's1', { description: 'x' } as any, ctx);
    expect(queryGSI).not.toHaveBeenCalled();
    expect(out.warnings).toBeUndefined();
  });
});
