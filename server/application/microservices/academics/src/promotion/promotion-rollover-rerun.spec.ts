import { describe, expect, it, jest } from '@jest/globals';
import { PromotionCommitService } from './promotion-commit.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const SCHOOL = '22222222-2222-2222-2222-222222222222';
const CTX = { userId: 'user-1', tenantId: '11111111-1111-1111-1111-111111111111', userRole: 'TenantAdmin' } as never;
const row = (over: Record<string, unknown> = {}) => ({
  entityKey: `ENROLLMENT#${SCHOOL}#ay1#st-1`, enrollmentId: 'e1', studentId: 'st-1', schoolId: SCHOOL,
  academicYearId: 'ay1', gradeLevel: '7', status: 'enrolled', version: 1, ...over,
});
const membership = { entityKey: `SEC_ENROLL#${SCHOOL}#sec-1#st-1`, schoolId: SCHOOL, sectionId: 'sec-1', studentId: 'st-1', isActive: true, enrolledAt: '2025-05-01T00:00:00Z' };

function world(enrollment: Record<string, unknown>, opts: { cards?: unknown[]; memberships?: unknown[] } = {}) {
  const writes: any[][] = [];
  const ddb = {
    getClient: jest.fn(async () => ({})),
    getTableName: () => 'tbl',
    queryGSI: jest.fn(async (...args: unknown[]) => ({ items: args[1] === 'GSI2' ? opts.memberships ?? [] : [enrollment], hasMore: false })),
    query: jest.fn(async () => ({ items: opts.cards ?? [] })),
    getItem: jest.fn(async (..._args: unknown[]) => enrollment),
    transactWrite: jest.fn(async (_c: unknown, items: any[]) => { writes.push(items); }),
  };
  const events = { publishEnrollmentPromoted: jest.fn(async () => undefined) };
  const service = new PromotionCommitService(ddb as never, events as never, new AcademicAuditService(ddb as never));
  const commit = (decision: string) => service.commit(SCHOOL, 'ay1', 'ay2', {
    decisions: [{ enrollmentId: 'e1', decision, ...(decision === 'promoted' ? { targetGradeLevel: '8' } : {}) }],
  } as never, CTX);
  const nextYearRow = () => writes.flat().find((w) => w.Put?.Item?.priorEnrollmentId === 'e1')?.Put.Item;
  return { commit, ddb, writes, nextYearRow };
}

describe('next year when the final result is already out', () => {
  const card = (status: string) => ({ cardId: 'c1', status, isActive: true, isTerminalExam: true, courseScores: [] });

  it('opens next year as enrolled, since no later publish will activate it', async () => {
    const { commit, nextYearRow } = world(row(), { cards: [card('published')] });
    await commit('promoted');
    expect(nextYearRow()).toMatchObject({ status: 'enrolled' });
  });

  it.each([['no card yet', []], ['a draft card', [card('draft')]]])('stays provisional with %s', async (_label, cards) => {
    const { commit, nextYearRow } = world(row(), { cards });
    await commit('promoted');
    expect(nextYearRow()).toMatchObject({ status: 'provisional' });
  });
});

describe('a withdrawal whose classrooms were not ended', () => {
  it('says so, rather than reporting a clean commit', async () => {
    const { commit, ddb, writes } = world(row(), { memberships: [membership] });
    ddb.transactWrite.mockImplementation(async (_c: unknown, items: any[]) => {
      if (items.some((i) => String(i.Update?.Key?.entityKey).startsWith('SEC_ENROLL'))) throw new Error('throttled');
      writes.push(items);
    });
    const res = await commit('withdrawn');
    expect(res.committedCount).toBe(1);
    expect(res.failures).toEqual([{ enrollmentId: 'e1', reason: expect.stringContaining('classroom') }]);
  });

  it('is finished by running the same commit again', async () => {
    const ended = row({ status: 'withdrawn', promotionDecision: 'withdrawn', exitWithdrawDate: '2026-03-31', version: 2 });
    const { commit, writes } = world(ended, { memberships: [membership] });
    const res = await commit('withdrawn');
    expect(writes.flat().some((w) => String(w.Update?.Key?.entityKey).startsWith('SEC_ENROLL'))).toBe(true);
    expect(res.committedCount).toBe(0);
  });
});
