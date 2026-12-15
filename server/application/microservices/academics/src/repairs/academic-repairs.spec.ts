/**
 * ACAD-10.B03 — owner-approved repairs: dry run by default, apply only with
 * confirm on an internal-dev tenant, TenantAdmin only, only the chosen items
 * the current plan still names, audited, and nothing left on a second apply.
 * The transactions over DynamoDB Local in academic-repairs.integration.spec.ts.
 */
import { BadRequestException } from '@nestjs/common';
import { repairDuplicatesSchema, repairGradeMismatchSchema, repairSectionCountersSchema } from '@aibrains/shared-types';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { unknownFields } from '../common/dto/strict-body';
import { AcademicRepairsController } from './academic-repairs.controller';
import { AcademicRepairsService } from './academic-repairs.service';
import { TenantAdminOnlyGuard } from './tenant-admin-only.guard';

const admin = { tenantId: 't', userId: 'admin-1', jwtToken: 'j', role: 'TenantAdmin' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const A = '11111111-0000-4000-8000-000000000001';
const B = '11111111-0000-4000-8000-000000000002';
const C = '11111111-0000-4000-8000-000000000003';

function build(opts: { tag?: string; sections?: any[]; members?: Record<string, number>; scores?: any[]; enrollments?: any[]; report?: any; groups?: any[]; dropFails?: string } = {}) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'table',
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => {
      if (sk === 'SECTION#') return { items: opts.sections ?? [] };
      if (sk.startsWith('SEC_ENROLL#')) return { items: Array.from({ length: opts.members?.[sk.split('#')[1]] ?? 0 }, (_, i) => ({ studentId: `s${i}` })) };
      if (sk === 'exam-score#') return { items: opts.scores ?? [] };
      if (sk === 'ENROLLMENT#') return { items: opts.enrollments ?? [] };
      return { items: [] };
    }),
  };
  const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
  const meta: any = { getTenantMetadata: jest.fn().mockResolvedValue({ tenantId: 't', tenantTag: opts.tag ?? 'internal-dev' }) };
  const sections: any = {
    gradeMismatchReport: jest.fn().mockResolvedValue(opts.report ?? { sections: [] }),
    dropStudent: jest.fn(async () => { if (opts.dropFails) throw new BadRequestException({ code: opts.dropFails }); }),
  };
  const students: any = { findDuplicateCandidates: jest.fn().mockResolvedValue({ items: opts.groups ?? [], hasMore: false }) };
  const merge: any = { merge: jest.fn().mockResolvedValue({}) };
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }) };
  return { svc: new AcademicRepairsService(ddb, scope, audit, meta, sections, students, merge), ddb, audit, meta, sections, merge };
}

const section = (id: string, currentEnrollment: number) => ({ entityKey: `SECTION#${SCHOOL}#${id}`, sectionId: id, currentEnrollment, isActive: true });

describe('repair gates (ACAD-10.B03)', () => {
  it('dry run by default: plans, writes nothing, needs no tag', async () => {
    const b = build({ tag: 'production', sections: [section('x', 3)], members: { x: 2 } });
    const out = await b.svc.sectionCounters({ schoolId: SCHOOL }, admin);
    expect(out).toMatchObject({ repair: 'section-counters', dryRun: true, counts: { planned: 1, applied: 0, skipped: 0 } });
    expect(out.items[0]).toMatchObject({ key: { sectionId: 'x' }, from: 3, to: 2, status: 'planned' });
    expect(b.audit.commit).not.toHaveBeenCalled();
    expect(b.meta.getTenantMetadata).not.toHaveBeenCalled();
  });

  it('apply needs confirm, an internal-dev tenant, and TenantAdmin', async () => {
    expect(await code(build().svc.sectionCounters({ schoolId: SCHOOL, apply: true }, admin))).toBe('REPAIR_CONFIRM_REQUIRED');
    expect(await code(build({ tag: 'production' }).svc.sectionCounters({ schoolId: SCHOOL, apply: true, confirm: true }, admin))).toBe('REPAIR_TENANT_NOT_INTERNAL');
    expect(await code(build({ tag: '' }).svc.sectionCounters({ schoolId: SCHOOL, apply: true, confirm: true }, admin))).toBe('REPAIR_TENANT_NOT_INTERNAL');
    expect(await code(build().svc.sectionCounters({ schoolId: SCHOOL }, { ...admin, role: 'User' }))).toBe('REPAIR_TENANT_ADMIN_ONLY');
    expect(await code(build({ tag: 'internal-dev-rehearsal' }).svc.sectionCounters({ schoolId: SCHOOL, apply: true, confirm: true }, admin))).toBe('ok');
  });

  it('drops and merges need the items chosen from a dry run', async () => {
    expect(await code(build().svc.gradeMismatch({ schoolId: SCHOOL, apply: true, confirm: true }, admin))).toBe('REPAIR_ITEMS_REQUIRED');
    expect(await code(build().svc.duplicates({ schoolId: SCHOOL, apply: true, confirm: true }, admin))).toBe('REPAIR_ITEMS_REQUIRED');
  });

  it('the bodies are strict and bounded', () => {
    expect(unknownFields(repairSectionCountersSchema, { schoolId: SCHOOL, force: true })).toEqual(['force']);
    expect(repairGradeMismatchSchema.safeParse({ schoolId: SCHOOL, items: [] }).success).toBe(false);
    expect(repairDuplicatesSchema.safeParse({ schoolId: SCHOOL, items: [{ survivorStudentId: 'x', duplicateStudentId: A }] }).success).toBe(false);
  });

  it('role table: TenantAdmin only', async () => {
    const h = () => createAccessHarness({ service: 'academics', guards: new Map([[TenantAdminOnlyGuard, () => new TenantAdminOnlyGuard()]]) as never });
    for (const handler of [AcademicRepairsController.prototype.sectionCounters, AcademicRepairsController.prototype.gradeMismatch, AcademicRepairsController.prototype.duplicates, AcademicRepairsController.prototype.examScoreStudents]) {
      const out = await roleTable(h(), { controller: AcademicRepairsController, handler, body: { schoolId: SCHOOL } }, async () => undefined);
      expect(Object.keys(out).filter((p) => out[p as keyof typeof out] === 'allow')).toEqual(['TenantAdmin']);
    }
  });
});

describe('section-counters', () => {
  it('sets each drifted counter to its roster, conditional on the stored value, with an audit row', async () => {
    const b = build({ sections: [section('x', 3), section('y', 1)], members: { x: 2, y: 1 } });
    const out = await b.svc.sectionCounters({ schoolId: SCHOOL, apply: true, confirm: true }, admin);
    expect(out.counts).toEqual({ planned: 0, applied: 1, skipped: 0 });
    const [, , items, events] = b.audit.commit.mock.calls[0];
    expect(items[0].Update).toMatchObject({ ConditionExpression: 'currentEnrollment = :from', ExpressionAttributeValues: expect.objectContaining({ ':from': 3, ':to': 2 }) });
    expect(events[0]).toMatchObject({ action: 'SECTION_COUNTER_REPAIRED', before: { currentEnrollment: 3 }, after: { currentEnrollment: 2 } });
  });

  it('a counter changed meanwhile is skipped as changed', async () => {
    const b = build({ sections: [section('x', 3)], members: { x: 2 } });
    b.audit.commit.mockRejectedValue(Object.assign(new Error('c'), { name: 'TransactionCanceledException' }));
    expect((await b.svc.sectionCounters({ schoolId: SCHOOL, apply: true, confirm: true }, admin)).items[0]).toMatchObject({ status: 'skipped', reason: 'changed' });
  });
});

describe('grade-mismatch', () => {
  const report = { sections: [{ sectionId: 'x', courseGrades: ['5'], students: [{ studentId: 's1', gradeLevel: '7' }, { studentId: 's2', gradeLevel: '9' }] }] };

  it('drops only the chosen members still on the report, as added_by_mistake through the audited drop', async () => {
    const b = build({ report });
    const out = await b.svc.gradeMismatch({ schoolId: SCHOOL, apply: true, confirm: true, items: [{ sectionId: 'x', studentId: 's1' }, { sectionId: 'x', studentId: 'gone' }] }, admin);
    expect(b.sections.dropStudent).toHaveBeenCalledTimes(1);
    expect(b.sections.dropStudent).toHaveBeenCalledWith('x', SCHOOL, 's1', admin, { reason: 'added_by_mistake' });
    expect(out.items.map((i) => [i.key.studentId, i.status, i.reason])).toEqual([['s1', 'applied', undefined], ['s2', 'skipped', 'not_chosen'], ['gone', 'skipped', 'not_planned']]);
  });

  it('a refused drop is skipped with its code', async () => {
    const b = build({ report, dropFails: 'SECTION_CLOSED' });
    expect((await b.svc.gradeMismatch({ schoolId: SCHOOL, apply: true, confirm: true, items: [{ sectionId: 'x', studentId: 's1' }] }, admin)).items[0]).toMatchObject({ status: 'skipped', reason: 'SECTION_CLOSED' });
  });
});

describe('duplicates', () => {
  const groups = [{ confidence: 'high', students: [{ studentId: A }, { studentId: B }], pairs: [{ studentIds: [A, B], confidence: 'high', reasonCodes: ['name_dob_exact'] }] }];

  it('merges only a chosen pair of one current candidate group, through the 5.B06 merge', async () => {
    const b = build({ groups });
    const out = await b.svc.duplicates({ schoolId: SCHOOL, apply: true, confirm: true, items: [{ survivorStudentId: A, duplicateStudentId: B }, { survivorStudentId: A, duplicateStudentId: C }] }, admin);
    expect(b.merge.merge).toHaveBeenCalledTimes(1);
    expect(b.merge.merge).toHaveBeenCalledWith(A, expect.objectContaining({ schoolId: SCHOOL, duplicateStudentId: B }), admin);
    expect(out.items.filter((i) => i.status === 'applied')).toHaveLength(1);
    expect(out.items.find((i) => i.key.duplicateStudentId === C)).toMatchObject({ status: 'skipped', reason: 'not_planned' });
  });

  it('a dry run lists the pairs with their confidence and reasons', async () => {
    expect((await build({ groups }).svc.duplicates({ schoolId: SCHOOL }, admin)).items).toEqual([
      { key: { studentId: A, otherStudentId: B }, from: 'high', to: ['name_dob_exact'], status: 'planned' },
    ]);
  });
});

describe('exam-score-students', () => {
  const score = (id: string, enrollmentId: string) => ({ examScoreId: id, examId: 'e1', enrollmentId, studentId: 'unknown' });

  it('re-points placeholder scores at their enrollment student, conditional on the placeholder; unresolvable ones are counted, not changed', async () => {
    const b = build({ scores: [score('sc1', 'en1'), score('sc2', 'en-missing')], enrollments: [{ enrollmentId: 'en1', studentId: 'st-1' }] });
    const out = await b.svc.examScoreStudents({ schoolId: SCHOOL, apply: true, confirm: true }, admin);
    expect(out).toMatchObject({ unresolved: 1, counts: { applied: 1 } });
    const [, , items, events] = b.audit.commit.mock.calls[0];
    expect(items[0].Update).toMatchObject({
      Key: { tenantId: 't', entityKey: 'EXAM_SCORE#e1#sc1' },
      ConditionExpression: 'studentId = :unknown AND enrollmentId = :enrollment',
      ExpressionAttributeValues: expect.objectContaining({ ':sid': 'st-1', ':gsi2pk': 'student#st-1' }),
    });
    expect(events[0]).toMatchObject({ action: 'EXAM_SCORE_STUDENT_REPAIRED', after: { studentId: 'st-1' } });
  });
});

describe('exam-score-duplicates (#1581 B10)', () => {
  const score = (id: string, enrollmentId: string, updatedAt: string, version = 1) => ({
    examScoreId: id, examId: 'e1', examCourseId: 'p1', enrollmentId, rawScore: 10, updatedAt, version,
  });

  it('a dry run names every extra row of a pair and the row kept, and writes nothing', async () => {
    const b = build({ scores: [score('old', 'en1', '2026-01-01'), score('new', 'en1', '2026-02-01'), score('solo', 'en2', '2026-01-01')] });
    const out = await b.svc.examScoreDuplicates({ schoolId: SCHOOL }, admin);
    expect(out).toMatchObject({ repair: 'exam-score-duplicates', dryRun: true, counts: { planned: 1 } });
    expect(out.items[0]).toMatchObject({ key: { examScoreId: 'old', enrollmentId: 'en1' }, to: { keptExamScoreId: 'new' } });
    expect(b.audit.commit).not.toHaveBeenCalled();
  });

  it('an apply soft-deletes the extra row under its version, audited; a production tenant is refused', async () => {
    const b = build({ scores: [score('old', 'en1', '2026-01-01', 2), score('new', 'en1', '2026-02-01')] });
    const out = await b.svc.examScoreDuplicates({ schoolId: SCHOOL, apply: true, confirm: true }, admin);
    expect(out.counts).toMatchObject({ applied: 1 });
    const [, , items, events] = b.audit.commit.mock.calls[0];
    expect(items[0].Update).toMatchObject({
      Key: { tenantId: 't', entityKey: 'EXAM_SCORE#e1#old' },
      ConditionExpression: 'version = :v AND (attribute_not_exists(isActive) OR isActive = :true)',
      ExpressionAttributeValues: expect.objectContaining({ ':false': false, ':v': 2 }),
    });
    expect(events[0]).toMatchObject({ action: 'EXAM_SCORE_DUPLICATE_REMOVED', after: { keptExamScoreId: 'new' } });
    expect(await code(build({ tag: 'production' }).svc.examScoreDuplicates({ schoolId: SCHOOL, apply: true, confirm: true }, admin))).toBe('REPAIR_TENANT_NOT_INTERNAL');
  });
});

describe('taken-markers repair (#1666)', () => {
  const day = '2026-11-19';
  function withMarkers(opts: { marker?: number; marks: string[]; roster: string[]; tag?: string }) {
    const b = build({ tag: opts.tag });
    b.ddb.query = jest.fn(async (_c: unknown, _t: string, prefix: string) => {
      if (prefix.startsWith('SEC_ATTEND_TAKEN#')) {
        return { items: opts.marker === undefined ? [] : [{ schoolId: SCHOOL, sectionId: 'sec-a', date: day, studentsRecorded: opts.marker }] };
      }
      if (prefix.startsWith(`SEC_ATTEND#${day}#sec-a#`)) return { items: opts.marks.map((studentId) => ({ studentId })) };
      if (prefix.startsWith('SEC_ATTEND#')) return { items: opts.marks.map((studentId) => ({ schoolId: SCHOOL, sectionId: 'sec-a', studentId })) };
      return { items: [] };
    });
    b.ddb.queryGSI = jest.fn(async () => ({ items: opts.roster.map((studentId) => ({ studentId, isActive: true, enrolledAt: '2026-01-01T00:00:00Z' })) }));
    b.ddb.updateItem = jest.fn().mockResolvedValue({});
    b.ddb.deleteItem = jest.fn().mockResolvedValue({});
    return b;
  }
  const dto = { schoolId: SCHOOL, from: day, to: day };

  it('a dry run plans a marker that disagrees with the roster students marked, and writes nothing', async () => {
    const b = withMarkers({ marker: 5, marks: ['s1', 's2', 's9'], roster: ['s1', 's2'] });
    const out = await b.svc.takenMarkers(dto, admin);
    expect(out).toMatchObject({ repair: 'taken-markers', dryRun: true, counts: { planned: 1, applied: 0, skipped: 0 } });
    expect(out.items[0]).toMatchObject({ key: { sectionId: 'sec-a', date: day }, from: 5, to: 2, status: 'planned' });
    expect(b.ddb.updateItem).not.toHaveBeenCalled();
    expect(b.ddb.deleteItem).not.toHaveBeenCalled();
  });

  it('a matching marker plans nothing', async () => {
    const out = await withMarkers({ marker: 2, marks: ['s1', 's2'], roster: ['s1', 's2'] }).svc.takenMarkers(dto, admin);
    expect(out.items).toEqual([]);
  });

  it('an apply on an internal tenant rewrites the marker; a marker with no roster marks is deleted', async () => {
    const fix = withMarkers({ marker: 1, marks: ['s1', 's2'], roster: ['s1', 's2'] });
    expect(await fix.svc.takenMarkers({ ...dto, apply: true, confirm: true }, admin)).toMatchObject({ counts: { planned: 0, applied: 1 } });
    expect(fix.ddb.updateItem).toHaveBeenCalledTimes(1);
    const stale = withMarkers({ marker: 3, marks: ['s9'], roster: ['s1'] });
    await stale.svc.takenMarkers({ ...dto, apply: true, confirm: true }, admin);
    expect(stale.ddb.deleteItem).toHaveBeenCalledTimes(1);
  });

  it('an apply is refused on a production tenant and a window over 31 days is refused', async () => {
    expect(await code(withMarkers({ marker: 5, marks: ['s1'], roster: ['s1'], tag: 'production' }).svc.takenMarkers({ ...dto, apply: true, confirm: true }, admin))).toBe('REPAIR_TENANT_NOT_INTERNAL');
    expect(await code(withMarkers({ marks: [], roster: [] }).svc.takenMarkers({ schoolId: SCHOOL, from: '2026-10-01', to: '2026-11-19' }, admin))).toBe('REPAIR_RANGE_INVALID');
  });
});
