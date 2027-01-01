/** POST /academics/result-cards?action=publish — every draft card of an exam, one by one. */
import { describe, expect, it, jest } from '@jest/globals';
import { ResultCardsService } from './result-cards.service';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;
const dto = { schoolId: '22222222-2222-4222-8222-222222222222', examId: '11111111-1111-4111-8111-111111111111' };
const card = (cardId: string, status: string, extra: Record<string, unknown> = {}) => ({
  entityKey: `RESULT_CARD#e-${cardId}#${cardId}`, entityType: 'RESULT_CARD', cardId, enrollmentId: `e-${cardId}`, studentId: `s-${cardId}`,
  schoolId: dto.schoolId, examId: dto.examId, status, isActive: true, version: 1, ...extra,
});

function service(cards: any[], exam: any = { examId: dto.examId, isActive: true }) {
  const rows = new Map<string, any>(cards.map((c) => [c.entityKey, c]));
  const ddb: any = {
    getClient: jest.fn<any>().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('EXAM')) return exam;
      return rows.has(key) ? { ...rows.get(key) } : null;
    }),
    queryGSI: jest.fn<any>().mockResolvedValue({ items: cards, lastEvaluatedKey: undefined, hasMore: false }),
    putItem: jest.fn(async (_c: unknown, item: any) => { rows.set(item.entityKey, { ...item }); }),
  };
  const events: any = { publishResultPublished: jest.fn<any>().mockResolvedValue(undefined) };
  const handoff: any = { handleResultPublished: jest.fn<any>().mockResolvedValue(undefined) };
  const svc = new ResultCardsService(ddb, events, handoff);
  return { svc, ddb, rows, row: (id: string) => rows.get(`RESULT_CARD#e-${id}#${id}`) };
}

describe('ResultCardsService.publishExamCards', () => {
  it('publishes the drafts, counts the published ones as skipped and ignores deleted cards', async () => {
    const { svc, row } = service([card('a', 'draft'), card('b', 'draft'), card('c', 'published'), card('d', 'draft', { isActive: false })]);
    await expect(svc.publishExamCards(dto, ctx)).resolves.toEqual({ examId: dto.examId, published: 2, alreadyPublished: 1, held: false, leftOut: 0, failed: [] });
    expect([row('a').status, row('b').status, row('d').status]).toEqual(['published', 'published', 'draft']);
  });

  it('counts a racing publish as already published and holds the run for a failing card', async () => {
    const { svc, ddb, rows, row } = service([card('a', 'draft'), card('b', 'draft')]);
    ddb.putItem.mockImplementation(async (_c: unknown, item: any) => {
      if (item.cardId === 'b') throw new Error('boom');
      if (item.cardId === 'a' && item.status === 'published') {
        rows.set(item.entityKey, { ...item, publishRunId: undefined });
        throw Object.assign(new Error('moved on'), { name: 'ConditionalCheckFailedException' });
      }
      rows.set(item.entityKey, { ...item });
    });
    const out = await svc.publishExamCards(dto, ctx);
    expect(out).toMatchObject({ published: 0, alreadyPublished: 1, held: true, failed: [{ cardId: 'b', studentId: 's-b', errorCode: 'RESULT_PUBLISH_FAILED' }] });
    expect(row('a').status).toBe('published');
  });

  it('leaves out the students named, and publishes them on the next press without the list', async () => {
    const cards = [card('a', 'draft'), card('b', 'draft')];
    const { svc, row, ddb } = service(cards);
    ddb.queryGSI.mockImplementation(async () => ({ items: [row('a'), row('b')], hasMore: false }));
    await expect(svc.publishExamCards({ ...dto, excludeStudentIds: ['s-b'] }, ctx)).resolves.toMatchObject({ published: 1, leftOut: 1, held: false });
    expect(row('b')).toMatchObject({ status: 'draft', leftOutAt: expect.any(String) });
    await expect(svc.publishExamCards(dto, ctx)).resolves.toMatchObject({ published: 1, alreadyPublished: 1, leftOut: 0 });
    expect(row('b').leftOutAt).toBeUndefined();
  });

  it('refuses a second press while a run is open, and a single card with it', async () => {
    const { svc, rows } = service([card('a', 'draft')]);
    const key = `RESULT_PUBLISH_RUN#${dto.schoolId}#${dto.examId}`;
    rows.set(key, { entityKey: key, runId: 'r1', state: 'open', claimedAt: new Date().toISOString(), excludeStudentIds: [], version: 1 });
    await expect(svc.publishExamCards(dto, ctx)).rejects.toMatchObject({ response: { errorCode: 'RESULT_RUN_OPEN' } });
    await expect(svc.publishResultCard('a', 'e-a', {}, ctx, undefined, dto.schoolId)).rejects.toMatchObject({ response: { errorCode: 'RESULT_RUN_OPEN' } });
  });

  it('keeps the grading key on the card as it was when published', async () => {
    const { svc, rows, row } = service([card('a', 'draft', { gradingPolicyId: 'p1' })]);
    const bands = [{ letter: 'A', minPercent: 80 }];
    rows.set(`GRADEPOLICY#${dto.schoolId}#p1`, { schemeType: 'letter_gpa', letterGrades: bands });
    await svc.publishExamCards(dto, ctx);
    expect(row('a').gradingKey).toEqual({ schemeType: 'letter_gpa', letterGrades: bands });
  });

  it('404s an unknown exam', async () => {
    const { svc } = service([], null);
    await expect(svc.publishExamCards(dto, ctx)).rejects.toMatchObject({ response: { errorCode: 'EXAM_NOT_FOUND' } });
  });
});
