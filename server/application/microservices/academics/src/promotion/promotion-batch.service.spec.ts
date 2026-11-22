/**
 * Promote, then close: the preview never offers a decision the commit refuses.
 * An association that has already ended (exited, or graduated by the year-end
 * close) is listed in `endedEnrollments` with the commit's reason and is not
 * evaluated; a row with no status has not ended and is evaluated.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { PromotionBatchService } from './promotion-batch.service';
import { PromotionEvaluatorService } from './promotion-evaluator.service';

type AnyArgs = unknown[];

const SCHOOL = '22222222-2222-2222-2222-222222222222';
const FROM_AY = '33333333-3333-3333-3333-333333333333';
const TARGET_AY = '44444444-4444-4444-4444-444444444444';
const CTX = { tenantId: 't-1', userId: 'u-1', jwtToken: 'jwt' } as never;

const row = (n: number, overrides: Record<string, unknown> = {}) => ({
  enrollmentId: `e-${n}`, studentId: `s-${n}`, studentName: `Student ${n}`, schoolId: SCHOOL, academicYearId: FROM_AY, gradeLevel: '7', status: 'enrolled', ...overrides,
});

function makeService(cohort: Array<Record<string, unknown>>) {
  const ddb = {
    getClient: jest.fn<(...args: AnyArgs) => Promise<unknown>>().mockResolvedValue({}),
    queryGSI: jest
      .fn<(...args: AnyArgs) => Promise<{ items: unknown[] }>>()
      .mockImplementation(async (...args: AnyArgs) => ({ items: args[1] === 'GSI1' ? cohort : [] })),
  };
  const events = { publishPromotionBatchEvaluated: jest.fn<(...args: AnyArgs) => Promise<void>>().mockResolvedValue(undefined) };
  const identity = { getAcademicYears: jest.fn<(...args: AnyArgs) => Promise<unknown[]>>().mockResolvedValue([{ yearId: FROM_AY, startDate: '2026-04-14', endDate: '2027-03-31' }]) };
  const rules = { listPromotionRules: jest.fn<(...args: AnyArgs) => Promise<unknown[]>>().mockResolvedValue([{ ruleId: 'r-1', passingThresholdPct: 35, minAttendancePct: 75, subjectsRequired: [] }]) };
  const attendance = { getStudentAttendanceSummary: jest.fn<(...args: AnyArgs) => Promise<unknown>>().mockResolvedValue({ attendanceRate: 95 }) };
  const service = new PromotionBatchService(ddb as never, events as never, identity as never, rules as never, new PromotionEvaluatorService(), attendance as never);
  return { service, attendance };
}

describe('promotion preview — ended associations are listed, not offered a decision', () => {
  it('lists each ended association with the commit\'s reason, evaluates the rest, and counts only those', async () => {
    const { service, attendance } = makeService([
      row(1),
      row(2, { status: 'graduated', exitWithdrawTypeDescriptor: 'End of school year' }),
      row(3, { status: 'withdrawn', exitWithdrawTypeDescriptor: 'Other' }),
      row(4, { status: undefined }),
      row(5, { status: 'suspended' }),
    ]);
    const result = await service.evaluate(SCHOOL, FROM_AY, TARGET_AY, '7', {}, CTX);
    expect(result.evaluatedCount).toBe(3);
    expect(result.results.map((r) => r.enrollmentId)).toEqual(['e-1', 'e-4', 'e-5']);
    expect(result.endedEnrollments).toEqual([
      { enrollmentId: 'e-2', studentId: 's-2', studentName: 'Student 2', status: 'graduated', reason: 'the enrollment has already ended (graduated); promote before closing the year' },
      { enrollmentId: 'e-3', studentId: 's-3', studentName: 'Student 3', status: 'withdrawn', reason: 'the enrollment has already ended (withdrawn); a promotion decision needs an enrollment that has not ended' },
    ]);
    expect(attendance.getStudentAttendanceSummary).toHaveBeenCalledTimes(3);
  });

  it('a cohort with nothing ended carries no endedEnrollments field', async () => {
    const { service } = makeService([row(1)]);
    const result = await service.evaluate(SCHOOL, FROM_AY, TARGET_AY, '7', {}, CTX);
    expect(result).not.toHaveProperty('endedEnrollments');
    expect(result.evaluatedCount).toBe(1);
  });
});
