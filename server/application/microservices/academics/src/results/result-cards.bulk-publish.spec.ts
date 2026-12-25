/** POST /academics/result-cards?action=publish — every draft card of an exam, one by one. */
import { describe, expect, it, jest } from '@jest/globals';
import { ResultCardsService } from './result-cards.service';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;
const dto = { schoolId: '22222222-2222-4222-8222-222222222222', examId: '11111111-1111-4111-8111-111111111111' };
const card = (cardId: string, status: string, extra: Record<string, unknown> = {}) => ({ cardId, enrollmentId: `e-${cardId}`, status, ...extra });

function service(cards: any[], exam: any = { examId: dto.examId, isActive: true }) {
  const ddb: any = {
    getClient: jest.fn<any>().mockResolvedValue({}),
    getItem: jest.fn<any>().mockResolvedValue(exam),
    queryGSI: jest.fn<any>().mockResolvedValue({ items: cards, lastEvaluatedKey: undefined, hasMore: false }),
  };
  const svc = new ResultCardsService(ddb, {} as any, {} as any);
  return { svc, publish: jest.spyOn(svc, 'publishResultCard') };
}

describe('ResultCardsService.publishExamCards', () => {
  it('publishes the drafts, counts the published ones as skipped and ignores deleted cards', async () => {
    const { svc, publish } = service([card('a', 'draft'), card('b', 'draft'), card('c', 'published'), card('d', 'draft', { isActive: false })]);
    publish.mockResolvedValue({} as any);
    await expect(svc.publishExamCards(dto, ctx)).resolves.toEqual({ examId: dto.examId, published: 2, alreadyPublished: 1, failed: [] });
    expect(publish).toHaveBeenCalledWith('a', 'e-a', { notes: undefined }, ctx, undefined, dto.schoolId);
  });

  it('reports a failing card and treats a racing publish as already published', async () => {
    const { svc, publish } = service([card('a', 'draft'), card('b', 'draft')]);
    publish.mockRejectedValueOnce({ response: { errorCode: 'RESULT_ALREADY_PUBLISHED' } }).mockRejectedValueOnce(new Error('boom'));
    const out = await svc.publishExamCards(dto, ctx);
    expect(out).toMatchObject({ published: 0, alreadyPublished: 1, failed: [{ cardId: 'b', errorCode: 'RESULT_PUBLISH_FAILED' }] });
  });

  it('404s an unknown exam', async () => {
    const { svc } = service([], null);
    await expect(svc.publishExamCards(dto, ctx)).rejects.toMatchObject({ response: { errorCode: 'EXAM_NOT_FOUND' } });
  });
});
