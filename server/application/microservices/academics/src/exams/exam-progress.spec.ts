/**
 * #1612 (B7) — exam list items carry `papersTotal` (one school-wide read of
 * the exam-course rows, not one per exam) and `publishedAt` (stamped when the
 * exam is published).
 */
import { describe, expect, it, jest } from '@jest/globals';
import { examResponseSchema } from '@aibrains/shared-types';
import { ExamsService } from './exams.service';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;
const exam = (examId: string, overrides: Record<string, unknown> = {}) => ({
  tenantId: 't1', entityKey: `EXAM#s1#${examId}`, entityType: 'EXAM',
  examId, schoolId: '22222222-2222-4222-8222-222222222222', examName: examId,
  academicYearId: '33333333-3333-4333-8333-333333333333', termId: '44444444-4444-4444-8444-444444444444',
  examType: 'terminal', startDate: '2026-11-01', endDate: '2026-11-10', status: 'in_progress', isActive: true, version: 1,
  createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
  ...overrides,
});
const E1 = '11111111-1111-4111-8111-111111111111';
const E2 = '55555555-5555-4555-8555-555555555555';

function service(ddb: any) {
  return new ExamsService(
    { getClient: jest.fn<any>().mockResolvedValue({}), ...ddb },
    { publishExamStatusTransitioned: jest.fn<any>().mockResolvedValue(undefined) } as any,
    { getTenantTimezone: jest.fn<any>().mockResolvedValue('Asia/Kathmandu') } as any,
    { getArchetype: jest.fn<any>().mockResolvedValue('PABSON') } as any,
  );
}

describe('listExams papersTotal', () => {
  it('counts each exam\'s papers from one exam-course read; an exam with none has 0', async () => {
    const queryGSI = jest.fn<any>(async (_c: any, _i: string, _pk: string, sk: string) => (sk === 'exam#'
      ? { items: [exam(E1), exam(E2, { status: 'published', publishedAt: '2026-11-20T04:15:00.000Z' })], hasMore: false }
      : { items: [{ examId: E1 }, { examId: E1 }, { examId: 'other-exam' }], hasMore: false }));
    const out = await service({ queryGSI }).listExams('s1', ctx);
    expect(out.items.map((e) => [e.examId, e.papersTotal, e.publishedAt])).toEqual([
      [E1, 2, undefined],
      [E2, 0, '2026-11-20T04:15:00.000Z'],
    ]);
    expect(queryGSI.mock.calls.map((c) => c[3])).toEqual(['exam#', 'exam-course#']);
    expect(queryGSI.mock.calls[1][2]).toBe('tenant#t1#school#s1');
    for (const item of out.items) {
      expect(examResponseSchema.parse(item)).toEqual(item);
      expect(item).not.toHaveProperty('isActive');
    }
  });

  it('an empty school reads no papers; a failed paper read leaves papersTotal out', async () => {
    const empty = jest.fn<any>().mockResolvedValue({ items: [], hasMore: false });
    await expect(service({ queryGSI: empty }).listExams('s1', ctx)).resolves.toMatchObject({ items: [] });
    expect(empty).toHaveBeenCalledTimes(1);

    const failing = jest.fn<any>(async (_c: any, _i: string, _pk: string, sk: string) => {
      if (sk === 'exam-course#') throw new Error('throttled');
      return { items: [exam(E1)], hasMore: false };
    });
    const [item] = (await service({ queryGSI: failing }).listExams('s1', ctx)).items;
    expect(item).not.toHaveProperty('papersTotal');
  });
});

describe('listExams result-card counts', () => {
  const E3 = '66666666-6666-4666-8666-666666666666';
  const list = (...items: any[]) => jest.fn<any>(async (_c: any, _i: string, _pk: string, sk: string) => (sk === 'exam#' ? { items, hasMore: false } : { items: [], hasMore: false }));
  const cardsOf = (pages: Record<string, any[][]>, fail: string[] = []) => jest.fn<any>(async (cmd: any) => {
    const examId = cmd.params.ExpressionAttributeValues[':pk'].replace('exam#', '');
    if (fail.includes(examId)) throw new Error('throttled');
    const index = cmd.params.ExclusiveStartKey?.page ?? 0;
    const examPages = pages[examId] ?? [[]];
    return { Items: examPages[index], LastEvaluatedKey: index + 1 < examPages.length ? { page: index + 1 } : undefined };
  });
  const run = (queryGSI: any, send: any) => service({ queryGSI, getClient: jest.fn<any>().mockResolvedValue({ send }), getTableName: () => 'tbl' }).listExams('s1', ctx);

  it('tallies live draft and published cards of generated exams over every page; other exams are untouched', async () => {
    const send = cardsOf({
      [E1]: [
        [{ status: 'draft', isActive: true }, { status: 'published', isActive: true }, { status: 'draft', isActive: false }],
        [{ status: 'draft' }, { status: 'published', isActive: true }],
      ],
      [E3]: [[]],
    });
    const out = await run(list(
      exam(E1, { status: 'closed', resultGenerationStatus: 'generated' }),
      exam(E2, { status: 'closed', resultGenerationStatus: 'pending' }),
      exam(E3, { status: 'published', resultGenerationStatus: 'generated' }),
    ), send);
    expect(out.items.map((e) => [e.examId, e.resultCardsDraftCount, e.resultCardsPublishedCount])).toEqual([
      [E1, 2, 2],
      [E2, undefined, undefined],
      [E3, 0, 0],
    ]);
    expect(out.items[1]).not.toHaveProperty('resultCardsDraftCount');
    const reads = send.mock.calls.map((c: any) => c[0].params);
    expect(reads.map((r: any) => r.ExpressionAttributeValues[':pk'])).toEqual([`exam#${E1}`, `exam#${E3}`, `exam#${E1}`]);
    expect(reads[0]).toMatchObject({ TableName: 'tbl', IndexName: 'GSI3', ProjectionExpression: '#status, isActive, publishRunId', ExpressionAttributeValues: { ':sk': 'result-card#' } });
    for (const item of out.items) expect(examResponseSchema.parse(item)).toEqual(item);
  });

  it('a failed count read leaves both counts out for that exam only', async () => {
    const send = cardsOf({ [E2]: [[{ status: 'published', isActive: true }]] }, [E1]);
    const out = await run(list(
      exam(E1, { status: 'closed', resultGenerationStatus: 'generated' }),
      exam(E2, { status: 'closed', resultGenerationStatus: 'generated' }),
    ), send);
    expect(out.items[0]).not.toHaveProperty('resultCardsDraftCount');
    expect(out.items[0]).not.toHaveProperty('resultCardsPublishedCount');
    expect(out.items[1]).toMatchObject({ resultCardsDraftCount: 0, resultCardsPublishedCount: 1, papersTotal: 0 });
  });

  it('reads at most five exams at a time, and none when no exam is generated', async () => {
    let inFlight = 0;
    let peak = 0;
    const send = jest.fn<any>(async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return { Items: [] };
    });
    const exams = Array.from({ length: 12 }, (_, i) => exam(`exam-${i}`, { status: 'closed', resultGenerationStatus: 'generated' }));
    await run(list(...exams), send);
    expect(send).toHaveBeenCalledTimes(12);
    expect(peak).toBeLessThanOrEqual(5);

    const none = jest.fn<any>();
    await run(list(exam(E1, { status: 'closed', resultGenerationStatus: 'failed' })), none);
    expect(none).not.toHaveBeenCalled();
  });
});

describe('transitionStatus publishedAt', () => {
  it('publishing stamps publishedAt; any other transition does not', async () => {
    const publish = jest.fn<any>(async () => exam(E1, { status: 'published', publishedAt: 'x' }));
    const result = { getItem: jest.fn<any>().mockResolvedValue(exam(E1, { status: 'closed' })), queryGSI: jest.fn<any>().mockResolvedValue({ items: [], hasMore: false }), updateItem: publish };
    await service(result).transitionStatus(E1, 's1', { targetStatus: 'published' } as any, ctx);
    const [, , , expr, values] = publish.mock.calls[0] as any[];
    expect(expr).toContain('publishedAt = :publishedAt');
    expect(values[':publishedAt']).toBe(values[':updatedAt']);

    const schedule = jest.fn<any>(async () => exam(E1, { status: 'scheduled' }));
    await service({ getItem: jest.fn<any>().mockResolvedValue(exam(E1, { status: 'draft' })), updateItem: schedule })
      .transitionStatus(E1, 's1', { targetStatus: 'scheduled' } as any, ctx);
    expect((schedule.mock.calls[0] as any[])[3]).not.toContain('publishedAt');
  });
});
