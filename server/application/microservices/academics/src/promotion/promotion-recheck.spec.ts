/**
 * A promotion confirmed before the result was out must not activate next year
 * for a student who then failed; a person's deliberate choice still stands.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { EnrollmentTransitionHandlerService } from '../enrollment/enrollment-transition-handler.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { PromotionCommitService } from './promotion-commit.service';

const TENANT = 't-1';
const SCHOOL = '22222222-2222-2222-2222-222222222222';
const FROM_AY = '33333333-3333-3333-3333-333333333333';
const TARGET_AY = '44444444-4444-4444-4444-444444444444';
const CTX = { tenantId: TENANT, userId: 'u-1', jwtToken: 'jwt' } as never;

const source = (overrides: Record<string, unknown> = {}) => ({
  enrollmentId: 'e-1', studentId: 's-1', schoolId: SCHOOL, academicYearId: FROM_AY, gradeLevel: '6', status: 'enrolled', version: 3, ...overrides,
});
const card = (pass: boolean, status = 'published') => ({
  cardId: 'c-1', enrollmentId: 'e-1', studentId: 's-1', academicYearId: FROM_AY, status, isTerminalExam: true,
  result: pass ? 'pass' : 'fail', courseScores: [{ courseId: 'm', pass, isPassing: true }],
});

function handlerFor(ay1: Record<string, unknown>, cards: object[]) {
  const ddb = {
    getSystemClient: () => ({}),
    queryGSI: jest.fn(async () => ({ items: [{ enrollmentId: 'p-1', status: 'provisional' }] })),
    query: jest.fn(async () => ({ items: cards })),
    getItem: jest.fn(async () => ay1),
    updateItem: jest.fn(async (..._args: unknown[]) => undefined),
  };
  const flip = { promoteProvisionalToEnrolled: jest.fn(async () => ({ flipped: 1, skipped: 0, failures: [] })) };
  const service = new EnrollmentTransitionHandlerService(ddb as never, flip as never);
  const publish = () => service.handleResultPublished({ tenantId: TENANT, cardId: 'c-1', enrollmentId: 'e-1', schoolId: SCHOOL, isTerminal: true } as never);
  return { ddb, flip, publish };
}

describe('publishing the final result rechecks a confirmed promotion', () => {
  it('holds next year and records why when the student failed', async () => {
    const { ddb, flip, publish } = handlerFor(source({ promotionDecision: 'promoted' }), [card(false)]);
    await publish();
    expect(flip.promoteProvisionalToEnrolled).not.toHaveBeenCalled();
    expect(ddb.updateItem.mock.calls[0]![4]).toMatchObject({ ':hold': { reason: 'final_result_failed', cardId: 'c-1' } });
  });

  it.each([
    ['the student passed', source({ promotionDecision: 'promoted' }), card(true)],
    ['a person promoted over the failed result', source({ promotionDecision: 'promoted', promotionOverride: { by: 'u' } }), card(false)],
    ['a person chose conditional', source({ promotionDecision: 'conditional' }), card(false)],
  ])('activates when %s', async (_name, ay1, published) => {
    const { flip, publish } = handlerFor(ay1, [published]);
    await publish();
    expect(flip.promoteProvisionalToEnrolled).toHaveBeenCalledTimes(1);
  });

  it('activates nothing when the recheck cannot be read', async () => {
    const { ddb, flip, publish } = handlerFor(source({ promotionDecision: 'promoted' }), [card(false)]);
    ddb.getItem.mockRejectedValue(new Error('throttled') as never);
    await publish();
    expect(flip.promoteProvisionalToEnrolled).not.toHaveBeenCalled();
  });
});

function commitFor(ay1: Record<string, unknown>, cards: object[]) {
  const written: any[] = [];
  const ddb = {
    getClient: async () => ({}),
    getTableName: () => 'table',
    queryGSI: async () => ({ items: [ay1] }),
    query: async () => ({ items: cards }),
    getItem: async () => ay1,
    transactWrite: async (_c: unknown, items: unknown[]) => { written.push(...(items as any[])); },
    putItem: async () => undefined,
  };
  const events = { publishEnrollmentPromoted: async () => undefined };
  const audit = new AcademicAuditService(ddb as never);
  const record = jest.spyOn(audit, 'commit').mockImplementation(async (_c, _ctx, items) => { written.push(...(items as any[])); return 'committed'; });
  const service = new PromotionCommitService(ddb as never, events as never, audit);
  const commit = (decision: string) => service.commit(SCHOOL, FROM_AY, TARGET_AY, {
    decisions: [{ enrollmentId: 'e-1', decision, ...(decision !== 'retained' && { targetGradeLevel: '7' }) }],
  } as never, CTX);
  return { commit, written, events: () => record.mock.calls.flatMap((c) => c[3]) };
}

describe('deciding on a failed result', () => {
  it('records a promotion made over a result that already shows a fail', async () => {
    const { commit, written, events } = commitFor(source(), [card(false, 'draft')]);
    await commit('promoted');
    expect(written[0].Update.ExpressionAttributeValues[':override']).toMatchObject({ reason: 'final_result_failed', by: 'u-1' });
    expect(events()).toEqual([expect.objectContaining({ action: 'STUDENT_PROMOTION_DECIDED_ON_FAILED_RESULT' })]);
  });

  const held = () => source({ promotionDecision: 'promoted', promotionHold: { reason: 'final_result_failed', cardId: 'c-1', heldAt: 'x' } });

  it.each([
    ['promoted', '7'],
    ['retained', '6'],
  ])('a held promotion can be decided again: %s', async (decision, grade) => {
    const { commit, written } = commitFor(held(), [card(false)]);
    await expect(commit(decision)).resolves.toMatchObject({ committedCount: 1 });
    expect(written[0].Update.UpdateExpression).toContain('REMOVE promotionHold');
    expect(written[1].Update.ExpressionAttributeValues).toMatchObject({ ':enrolled': 'enrolled', ':grade': grade });
  });

  it('a held promotion takes no exit decision', async () => {
    const { commit, written } = commitFor(held(), [card(false)]);
    await expect(commit('withdrawn')).resolves.toMatchObject({ committedCount: 0 });
    expect(written).toEqual([]);
  });
});
