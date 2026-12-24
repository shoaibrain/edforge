/**
 * PromotionCommitService Spec — Sprint D.2.6
 *
 * Focus areas:
 *   - Happy path: chunked transactWrite produces the right ops mix
 *     (Update AY1 + Put AY2 provisional for promoted decisions)
 *   - retained → only Update AY1, no AY2 row created
 *   - graduated/withdrawn/transferred_out → the shared exit transition + audit row, no AY2 row
 *   - a decision on an association that has ended, the year-end close's
 *     graduation included → per-row failure (promote, then close); a
 *     non-terminal or status-less one takes every decision as on main
 *   - a withdrawn or transferred_out decision ends the student's classrooms
 *   - Source-enrollment-not-found → row appears in failures, NOT in chunk
 *   - Chunk failure rolls back chunk only; failures list populated
 */

import { describe, expect, it, jest } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { PromotionCommitService } from './promotion-commit.service';
import type { Enrollment } from '../common/entities/enrollment.entity';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { PromotionDecision } from '@aibrains/shared-types';

type AnyArgs = unknown[];

const TENANT = '11111111-1111-1111-1111-111111111111';
const SCHOOL = '22222222-2222-2222-2222-222222222222';
const FROM_AY = 'ay-2025';
const TARGET_AY = 'ay-2026';
const CTX = {
  userId: 'user-1',
  tenantId: TENANT,
  email: 'op@example.com',
  role: 'TenantAdmin',
  jwtToken: 'jwt',
};

function makeAy1Enrollment(overrides: Partial<Enrollment> = {}): Enrollment {
  const enrollmentId = overrides.enrollmentId ?? '00000000-0000-0000-0000-000000000001';
  const studentId = overrides.studentId ?? '00000000-0000-0000-0000-000000000aaa';
  return {
    tenantId: TENANT,
    entityKey: `ENROLLMENT#${SCHOOL}#${FROM_AY}#${studentId}`,
    entityType: 'ENROLLMENT',
    enrollmentId,
    studentId,
    schoolId: SCHOOL,
    academicYearId: FROM_AY,
    gradeLevel: '7',
    status: 'enrolled',
    entryDate: '2025-04-15',
    enrollmentDate: '2025-04-15',
    startDate: '2025-04-15',
    enrollmentType: 'returning',
    gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`,
    gsi1sk: `ENROLLMENT#${FROM_AY}#7`,
    gsi2pk: studentId,
    gsi2sk: `ENROLLMENT#${FROM_AY}`,
    version: 1,
    createdAt: '2025-04-15T00:00:00Z',
    updatedAt: '2025-04-15T00:00:00Z',
    createdBy: 'user-1',
    updatedBy: 'user-1',
    ...overrides,
  };
}

function makeService(opts: { pre: Enrollment[]; sections?: unknown[] } = { pre: [] }) {
  const ddb = {
    getClient: jest.fn<(...args: AnyArgs) => Promise<unknown>>().mockResolvedValue({}),
    getTableName: jest.fn<() => string>().mockReturnValue('edforge-academics-test'),
    // The year's associations from GSI1, then each one by key; GSI2 holds the exit cascade's classroom memberships.
    queryGSI: jest
      .fn<(...args: AnyArgs) => Promise<{ items: unknown[]; hasMore: boolean }>>()
      .mockImplementation(async (...args: AnyArgs) => ({ items: args[1] === 'GSI2' ? opts.sections ?? [] : opts.pre, hasMore: false })),
    // Final result cards of an enrollment.
    query: jest.fn<(...args: AnyArgs) => Promise<{ items: unknown[] }>>().mockResolvedValue({ items: [] }),
    getItem: jest
      .fn<(...args: AnyArgs) => Promise<Enrollment | null>>()
      .mockImplementation(async (...args: AnyArgs) => opts.pre.find((e) => e.entityKey === args[2]) ?? null),
    transactWrite: jest
      .fn<(...args: AnyArgs) => Promise<void>>()
      .mockResolvedValue(undefined),
  };
  const events = {
    publishEnrollmentPromoted: jest
      .fn<(...args: AnyArgs) => Promise<void>>()
      .mockResolvedValue(undefined),
  };
  return {
    service: new PromotionCommitService(ddb as never, events as never, new AcademicAuditService(ddb as never)),
    ddb,
    events,
  };
}

// ============================================
// BadRequest guards
// ============================================

describe('commit — guards', () => {
  it('rejects fromAyId === targetAyId', async () => {
    const { service } = makeService();
    await expect(
      service.commit(SCHOOL, FROM_AY, FROM_AY, { decisions: [{ enrollmentId: 'e1', decision: 'retained' }] }, CTX),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects oversized decisions[]', async () => {
    const { service } = makeService();
    const tooMany = Array.from({ length: 501 }, (_, i) => ({
      enrollmentId: `e${i}`,
      decision: 'retained' as const,
    }));
    await expect(
      service.commit(SCHOOL, FROM_AY, TARGET_AY, { decisions: tooMany }, CTX),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

// ============================================
// Happy path — promoted decision
// ============================================

describe('commit — promoted decision', () => {
  it('writes BOTH Update (AY1) + Put (AY2 provisional) in transactWrite', async () => {
    const ay1 = makeAy1Enrollment();
    const { service, ddb, events } = makeService({ pre: [ay1] });

    const result = await service.commit(
      SCHOOL,
      FROM_AY,
      TARGET_AY,
      {
        decisions: [
          { enrollmentId: ay1.enrollmentId, decision: 'promoted', targetGradeLevel: '8' },
        ],
      },
      CTX,
    );

    expect(result.committedCount).toBe(1);
    expect(result.chunksSucceeded).toBe(1);

    const ops = ddb.transactWrite.mock.calls[0][1] as Array<Record<string, unknown>>;
    expect(ops).toHaveLength(2);
    // Op 1: Update AY1
    const updateOp = (ops[0] as { Update: { UpdateExpression: string; ConditionExpression: string; ExpressionAttributeValues: Record<string, unknown> } }).Update;
    expect(updateOp.ConditionExpression).toBe('attribute_not_exists(promotionDecision) AND #status = :current AND #version = :expectedVersion');
    expect(updateOp.UpdateExpression).toContain('#version = if_not_exists(#version, :zero) + :inc');
    expect(updateOp.ExpressionAttributeValues).toMatchObject({ ':decision': 'promoted', ':current': 'enrolled', ':expectedVersion': 1 });
    // Op 2: Put AY2 provisional
    const putOp = (ops[1] as { Put: { Item: Enrollment; ConditionExpression: string } }).Put;
    expect(putOp.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(putOp.Item.status).toBe('provisional');
    expect(putOp.Item.priorEnrollmentId).toBe(ay1.enrollmentId);
    expect(putOp.Item.gradeLevel).toBe('8');
    expect(putOp.Item.gsi10pk).toBe(`prior-enrollment#${ay1.enrollmentId}`);
    expect(events.publishEnrollmentPromoted).toHaveBeenCalled();
  });
});

// ============================================
// retained / graduated / withdrawn
// ============================================

describe('commit — terminal decisions', () => {
  it('retained → only Update AY1, NO AY2 Put', async () => {
    const ay1 = makeAy1Enrollment();
    const { service, ddb } = makeService({ pre: [ay1] });

    await service.commit(
      SCHOOL,
      FROM_AY,
      TARGET_AY,
      { decisions: [{ enrollmentId: ay1.enrollmentId, decision: 'retained' }] },
      CTX,
    );

    const ops = ddb.transactWrite.mock.calls[0][1] as unknown[];
    expect(ops).toHaveLength(1); // only the Update; no AY2 Put
  });

  it('graduated → the shared exit transition on AY1, with its audit row', async () => {
    const ay1 = makeAy1Enrollment();
    const { service, ddb } = makeService({ pre: [ay1] });

    await service.commit(
      SCHOOL,
      FROM_AY,
      TARGET_AY,
      { decisions: [{ enrollmentId: ay1.enrollmentId, decision: 'graduated' }] },
      CTX,
    );

    const ops = ddb.transactWrite.mock.calls[0][1] as Array<{
      Update?: { UpdateExpression: string; ConditionExpression: string; ExpressionAttributeValues: Record<string, unknown> };
      Put?: { Item: Record<string, unknown> };
    }>;
    // The shared exit transition plus its audit row, no AY2 Put.
    expect(ops).toHaveLength(2);
    const exit = ops[0]!.Update!;
    expect(exit.ConditionExpression).toBe('attribute_not_exists(promotionDecision) AND #status = :current AND #version = :expectedVersion');
    expect(exit.UpdateExpression).toContain('exitWithdrawDate = :exitWithdrawDate');
    expect(exit.UpdateExpression).toContain('promotionDecision = :decision');
    expect(exit.ExpressionAttributeValues).toMatchObject({ ':status': 'graduated', ':current': 'enrolled', ':decision': 'graduated', ':exitWithdrawTypeDescriptor': 'Graduated', ':expectedVersion': 1 });
    expect(ops[1]!.Put!.Item).toMatchObject({ action: 'STUDENT_GRADUATED' });
  });

  it('transferred_out → the shared exit transition with status=transferred', async () => {
    const ay1 = makeAy1Enrollment();
    const { service, ddb } = makeService({ pre: [ay1] });

    await service.commit(
      SCHOOL,
      FROM_AY,
      TARGET_AY,
      { decisions: [{ enrollmentId: ay1.enrollmentId, decision: 'transferred_out' }] },
      CTX,
    );
    const ops = ddb.transactWrite.mock.calls[0][1] as Array<{
      Update: { ExpressionAttributeValues: Record<string, unknown> };
    }>;
    expect(ops[0]!.Update.ExpressionAttributeValues).toMatchObject({ ':status': 'transferred', ':exitWithdrawTypeDescriptor': 'Transferred' });
  });
});

// ============================================
// Pre-read failure handling
// ============================================

describe('commit — pre-read failures', () => {
  it('missing source AY1 enrollment → failures[] populated, NOT in transactWrite chunk', async () => {
    const { service, ddb } = makeService({ pre: [] /* no pre-existing rows */ });

    const result = await service.commit(
      SCHOOL,
      FROM_AY,
      TARGET_AY,
      { decisions: [{ enrollmentId: 'missing-uuid', decision: 'retained' }] },
      CTX,
    );

    expect(result.committedCount).toBe(0);
    expect(result.failures).toEqual([
      { enrollmentId: 'missing-uuid', reason: 'source AY1 enrollment not found' },
    ]);
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });
});

// ============================================
// Chunk failure
// ============================================

describe('commit — chunk failure', () => {
  it('TransactionCanceledException on a chunk → every decision in chunk shows up in failures[]', async () => {
    const ay1a = makeAy1Enrollment({ enrollmentId: 'e1', studentId: 's1' });
    const ay1b = makeAy1Enrollment({ enrollmentId: 'e2', studentId: 's2' });
    const { service, ddb } = makeService({ pre: [ay1a, ay1b] });

    const tx = Object.assign(new Error('chunk canceled'), { name: 'TransactionCanceledException' });
    ddb.transactWrite.mockRejectedValueOnce(tx);

    const result = await service.commit(
      SCHOOL,
      FROM_AY,
      TARGET_AY,
      {
        decisions: [
          { enrollmentId: 'e1', decision: 'retained' },
          { enrollmentId: 'e2', decision: 'retained' },
        ],
      },
      CTX,
    );

    expect(result.committedCount).toBe(0);
    expect(result.chunksSucceeded).toBe(0);
    expect(result.failures).toHaveLength(2);
    expect(result.failures!.map((f) => f.enrollmentId).sort()).toEqual(['e1', 'e2']);
  });

  it('a cancelled chunk refuses only the decisions whose rows changed, and commits the rest', async () => {
    const pre = ['1', '2', '3'].map((n) => makeAy1Enrollment({ enrollmentId: `e${n}`, studentId: `s${n}`, entityKey: `ENROLLMENT#${SCHOOL}#${FROM_AY}#s${n}` }));
    const { service, ddb } = makeService({ pre });
    ddb.transactWrite.mockRejectedValueOnce(Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      // e1's update, e2's exit, e2's audit row: e2's association changed.
      CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }, { Code: 'None' }, { Code: 'None' }],
    }));
    const result = await service.commit(SCHOOL, FROM_AY, TARGET_AY, {
      decisions: [{ enrollmentId: 'e1', decision: 'retained' }, { enrollmentId: 'e2', decision: 'graduated' }, { enrollmentId: 'e3', decision: 'retained' }],
    }, CTX);
    expect(result.committedCount).toBe(2);
    expect(result.failures).toEqual([{ enrollmentId: 'e2', reason: expect.stringContaining('changed meanwhile') }]);
    const retried = ddb.transactWrite.mock.calls[1][1] as Array<{ Update?: { Key: { entityKey: string } } }>;
    expect(retried.map((o) => o.Update?.Key.entityKey)).toEqual([pre[0]!.entityKey, pre[2]!.entityKey]);
  });

  it('chunks stay within 100 transaction items, counting each decision\'s AY2 Put', async () => {
    const pre = Array.from({ length: 60 }, (_, i) => makeAy1Enrollment({ enrollmentId: `e${i}`, studentId: `s${i}`, entityKey: `ENROLLMENT#${SCHOOL}#${FROM_AY}#s${i}` }));
    const { service, ddb } = makeService({ pre });
    const result = await service.commit(SCHOOL, FROM_AY, TARGET_AY, {
      decisions: pre.map((e) => ({ enrollmentId: e.enrollmentId, decision: 'promoted' as const, targetGradeLevel: '8' })),
    }, CTX);
    expect(result).toMatchObject({ committedCount: 60, chunksTotal: 2, chunksSucceeded: 2 });
    expect(ddb.transactWrite.mock.calls.map((c) => (c[1] as unknown[]).length)).toEqual([100, 20]);
  });
});

// ============================================
// A decision on an association that has ended (independent review P1)
// ============================================

describe('commit — only an association that has not ended takes a decision', () => {
  it.each<[Enrollment['status'], PromotionDecision]>([
    ['withdrawn', 'graduated'], ['graduated', 'withdrawn'], ['transferred', 'transferred_out'],
    ['withdrawn', 'promoted'], ['transferred', 'conditional'], ['graduated', 'retained'],
    ['expelled', 'graduated'], ['completed', 'promoted'], ['completed', 'retained'],
  ])('a %s association refuses %s as a per-row failure; the other rows commit', async (status, decision) => {
    const left = makeAy1Enrollment({ enrollmentId: 'e-left', studentId: 's-left', entityKey: `ENROLLMENT#${SCHOOL}#${FROM_AY}#s-left`, status });
    const staying = makeAy1Enrollment({ enrollmentId: 'e-stay', studentId: 's-stay', entityKey: `ENROLLMENT#${SCHOOL}#${FROM_AY}#s-stay` });
    const { service, ddb } = makeService({ pre: [left, staying] });
    const result = await service.commit(SCHOOL, FROM_AY, TARGET_AY, {
      decisions: [
        { enrollmentId: 'e-left', decision, ...(decision === 'promoted' || decision === 'conditional' ? { targetGradeLevel: '8' } : {}) },
        { enrollmentId: 'e-stay', decision: 'retained' },
      ],
    }, CTX);
    expect(result.committedCount).toBe(1);
    expect(result.failures).toEqual([{ enrollmentId: 'e-left', reason: `the enrollment has already ended (${status}); a promotion decision needs an enrollment that has not ended` }]);
    const ops = ddb.transactWrite.mock.calls[0][1] as Array<{ Update?: { Key: { entityKey: string } }; Put?: unknown }>;
    expect(ops).toHaveLength(1);
    expect(ops[0]!.Update!.Key.entityKey).toBe(staying.entityKey);
  });

  it('reads the association by key, consistently, not the GSI copy', async () => {
    const ay1 = makeAy1Enrollment();
    const { service, ddb } = makeService({ pre: [ay1] });
    ddb.queryGSI.mockResolvedValueOnce({ items: [{ ...ay1, status: 'enrolled', version: 0 }], hasMore: false });
    ddb.getItem.mockResolvedValueOnce({ ...ay1, status: 'withdrawn', version: 2 });
    const result = await service.commit(SCHOOL, FROM_AY, TARGET_AY, { decisions: [{ enrollmentId: ay1.enrollmentId, decision: 'graduated' }] }, CTX);
    expect(ddb.getItem).toHaveBeenCalledWith({}, TENANT, ay1.entityKey, true);
    expect(result.failures).toEqual([{ enrollmentId: ay1.enrollmentId, reason: expect.stringContaining('has already ended (withdrawn)') }]);
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });
});

// ============================================
// Re-review: a non-terminal association exits as on main; close, then promote
// ============================================

type Op = {
  Update?: { Key: { entityKey: string }; UpdateExpression: string; ConditionExpression: string; ExpressionAttributeValues: Record<string, unknown> };
  Put?: { Item: Record<string, unknown> };
};

describe('commit — a non-terminal association takes an exit decision as before', () => {
  it.each<[Enrollment['status'], PromotionDecision]>([
    ['suspended', 'graduated'], ['pending', 'graduated'], ['provisional', 'graduated'],
    ['suspended', 'transferred_out'], ['pending', 'transferred_out'], ['provisional', 'transferred_out'],
  ])('a %s association takes %s through the shared exit transition', async (status, decision) => {
    const ay1 = makeAy1Enrollment({ status });
    const { service, ddb } = makeService({ pre: [ay1] });
    const result = await service.commit(SCHOOL, FROM_AY, TARGET_AY, { decisions: [{ enrollmentId: ay1.enrollmentId, decision }] }, CTX);
    expect(result).toMatchObject({ committedCount: 1, failures: undefined });
    const ops = ddb.transactWrite.mock.calls[0][1] as Op[];
    expect(ops[0]!.Update!.ExpressionAttributeValues).toMatchObject({ ':current': status, ':decision': decision });
    expect(ops[0]!.Update!.UpdateExpression).toContain('exitWithdrawDate = :exitWithdrawDate');
  });
});

describe('commit — promote, then close: the year-end close ends the association', () => {
  const closed = () => makeAy1Enrollment({ status: 'graduated', exitWithdrawDate: '2026-03-31', exitWithdrawTypeDescriptor: 'End of school year', version: 2 });

  it.each<PromotionDecision>(['promoted', 'conditional', 'retained', 'graduated', 'withdrawn', 'transferred_out'])(
    '%s is refused as a per-row failure that names the order, with no write and no AY2 row',
    async (decision) => {
      const ay1 = closed();
      const { service, ddb } = makeService({ pre: [ay1] });
      const result = await service.commit(SCHOOL, FROM_AY, TARGET_AY, {
        decisions: [{ enrollmentId: ay1.enrollmentId, decision, ...(decision === 'promoted' || decision === 'conditional' ? { targetGradeLevel: '8' } : {}) }],
      }, CTX);
      expect(result).toMatchObject({
        committedCount: 0,
        chunksTotal: 0,
        failures: [{ enrollmentId: ay1.enrollmentId, reason: 'the enrollment has already ended (graduated); promote before closing the year' }],
      });
      expect(ddb.transactWrite).not.toHaveBeenCalled();
    },
  );

  it('a graduation that was not the close is refused with the generic ended reason', async () => {
    const ay1 = makeAy1Enrollment({ status: 'graduated', exitWithdrawTypeDescriptor: 'Graduated', version: 2 });
    const { service } = makeService({ pre: [ay1] });
    const result = await service.commit(SCHOOL, FROM_AY, TARGET_AY, { decisions: [{ enrollmentId: ay1.enrollmentId, decision: 'retained' }] }, CTX);
    expect(result.failures).toEqual([{ enrollmentId: ay1.enrollmentId, reason: 'the enrollment has already ended (graduated); a promotion decision needs an enrollment that has not ended' }]);
  });
});

describe('commit — a row with no status predates stored statuses and takes every decision, as on main', () => {
  it.each<PromotionDecision>(['promoted', 'retained', 'graduated', 'withdrawn'])('%s is guarded on the status still being absent', async (decision) => {
    const ay1 = makeAy1Enrollment({ status: undefined as unknown as Enrollment['status'] });
    const { service, ddb } = makeService({ pre: [ay1] });
    const result = await service.commit(SCHOOL, FROM_AY, TARGET_AY, {
      decisions: [{ enrollmentId: ay1.enrollmentId, decision, ...(decision === 'promoted' ? { targetGradeLevel: '8' } : {}) }],
    }, CTX);
    expect(result).toMatchObject({ committedCount: 1, failures: undefined });
    const update = (ddb.transactWrite.mock.calls[0][1] as Op[])[0]!.Update!;
    expect(update.ConditionExpression).toContain('attribute_not_exists(#status) AND #version = :expectedVersion');
    expect(update.ExpressionAttributeValues).not.toHaveProperty(':current');
  });
});

describe('commit — reasons and counts when a chunk commits in part', () => {
  it('a next-year row that already exists is reported as such, not as a retry', async () => {
    const ay1 = makeAy1Enrollment();
    const { service, ddb } = makeService({ pre: [ay1] });
    ddb.transactWrite.mockRejectedValueOnce(Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
    }));
    const result = await service.commit(SCHOOL, FROM_AY, TARGET_AY, {
      decisions: [{ enrollmentId: ay1.enrollmentId, decision: 'promoted', targetGradeLevel: '8' }],
    }, CTX);
    expect(result.failures).toEqual([{ enrollmentId: ay1.enrollmentId, reason: 'the student already has an enrollment in the target year; retrying will not help' }]);
  });

  it('chunksSucceeded counts only chunks whose every decision committed', async () => {
    const pre = ['1', '2'].map((n) => makeAy1Enrollment({ enrollmentId: `e${n}`, studentId: `s${n}`, entityKey: `ENROLLMENT#${SCHOOL}#${FROM_AY}#s${n}` }));
    const { service, ddb } = makeService({ pre });
    ddb.transactWrite.mockRejectedValueOnce(Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
    }));
    const result = await service.commit(SCHOOL, FROM_AY, TARGET_AY, {
      decisions: [{ enrollmentId: 'e1', decision: 'retained' }, { enrollmentId: 'e2', decision: 'retained' }],
    }, CTX);
    expect(result).toMatchObject({ committedCount: 1, chunksTotal: 1, chunksSucceeded: 0, failures: [{ enrollmentId: 'e1', reason: expect.stringContaining('changed meanwhile') }] });
  });
});

describe('commit — a withdrawal or transfer out ends the student\'s classrooms', () => {
  const membership = (studentId: string) => ({
    entityKey: `SEC_ENROLL#${SCHOOL}#sec-1#${studentId}`, schoolId: SCHOOL, sectionId: 'sec-1', studentId, isActive: true, enrolledAt: '2025-05-01T00:00:00Z',
  });

  it.each<PromotionDecision>(['withdrawn', 'transferred_out'])('%s ends each active membership at the school with its audit row', async (decision) => {
    const ay1 = makeAy1Enrollment();
    const { service, ddb } = makeService({ pre: [ay1], sections: [membership(ay1.studentId)] });
    await service.commit(SCHOOL, FROM_AY, TARGET_AY, { decisions: [{ enrollmentId: ay1.enrollmentId, decision }] }, CTX);
    expect(ddb.queryGSI).toHaveBeenCalledWith({}, 'GSI2', ay1.studentId, `SEC_ENROLL#${FROM_AY}#`, 'begins_with', expect.any(String), expect.objectContaining({ ':schoolId': SCHOOL }), undefined, expect.any(Number), true, undefined);
    expect(ddb.transactWrite).toHaveBeenCalledTimes(2);
    const ops = ddb.transactWrite.mock.calls[1][1] as Op[];
    expect(ops[0]!.Update).toMatchObject({ Key: { entityKey: membership(ay1.studentId).entityKey }, ExpressionAttributeValues: { ':isActive': false, ':dropReason': `Promotion commit: ${decision}` } });
    expect(ops[2]!.Put!.Item).toMatchObject({ action: 'SECTION_STUDENT_DROPPED' });
  });

  it.each<PromotionDecision>(['graduated', 'promoted', 'retained'])('%s leaves the classrooms, as the year-end close does', async (decision) => {
    const ay1 = makeAy1Enrollment();
    const { service, ddb } = makeService({ pre: [ay1], sections: [membership(ay1.studentId)] });
    await service.commit(SCHOOL, FROM_AY, TARGET_AY, { decisions: [{ enrollmentId: ay1.enrollmentId, decision, ...(decision === 'promoted' ? { targetGradeLevel: '8' } : {}) }] }, CTX);
    expect(ddb.queryGSI.mock.calls.some((c) => c[1] === 'GSI2')).toBe(false);
    expect(ddb.transactWrite).toHaveBeenCalledTimes(1);
  });

  it('a refused withdrawal ends no classroom', async () => {
    const ay1 = makeAy1Enrollment({ status: 'transferred' });
    const { service, ddb } = makeService({ pre: [ay1], sections: [membership(ay1.studentId)] });
    await service.commit(SCHOOL, FROM_AY, TARGET_AY, { decisions: [{ enrollmentId: ay1.enrollmentId, decision: 'withdrawn' }] }, CTX);
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });
});

describe('commit — dry run (W1C-2.5, #1554)', () => {
  it('writes nothing and lists the outcome of each decision the commit would make', async () => {
    const a = makeAy1Enrollment({ studentName: 'Asha Rai', gradeLevel: '10' });
    const b = makeAy1Enrollment({ enrollmentId: '00000000-0000-0000-0000-000000000002', studentId: '00000000-0000-0000-0000-000000000bbb', entityKey: `ENROLLMENT#${SCHOOL}#${FROM_AY}#00000000-0000-0000-0000-000000000bbb` });
    const { service, ddb, events } = makeService({ pre: [a, b] });
    const res = await service.commit(SCHOOL, FROM_AY, TARGET_AY, {
      dryRun: true,
      decisions: [
        { enrollmentId: a.enrollmentId, decision: 'graduated' },
        { enrollmentId: b.enrollmentId, decision: 'promoted', targetGradeLevel: '8' },
        { enrollmentId: '00000000-0000-0000-0000-000000000099', decision: 'retained' },
      ],
    }, CTX);
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(events.publishEnrollmentPromoted).not.toHaveBeenCalled();
    expect(res).toMatchObject({ dryRun: true, committedCount: 0, chunksTotal: 0, chunksSucceeded: 0 });
    expect(res.outcomes).toEqual([
      { enrollmentId: a.enrollmentId, studentId: a.studentId, studentName: 'Asha Rai', gradeLevel: '10', decision: 'graduated', status: 'graduated' },
      { enrollmentId: b.enrollmentId, studentId: b.studentId, gradeLevel: '7', decision: 'promoted', status: 'enrolled', nextYearGradeLevel: '8' },
    ]);
    expect(res.failures).toEqual([{ enrollmentId: '00000000-0000-0000-0000-000000000099', reason: 'source AY1 enrollment not found' }]);
  });

  it('a decision the write-once guard would refuse is a failure, not an outcome', async () => {
    const decided = makeAy1Enrollment({ promotionDecision: 'promoted' } as Partial<Enrollment>);
    const { service } = makeService({ pre: [decided] });
    const res = await service.commit(SCHOOL, FROM_AY, TARGET_AY, { dryRun: true, decisions: [{ enrollmentId: decided.enrollmentId, decision: 'retained' }] }, CTX);
    expect(res.outcomes).toEqual([]);
    expect(res.failures).toEqual([{ enrollmentId: decided.enrollmentId, reason: expect.stringContaining('already has a decision') }]);
  });
});
