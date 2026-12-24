/** Cards stored with a position across every grade read with the position within their grade, unchanged in storage. */
import { ResultCardsService } from './result-cards.service';

const stored = (enrollmentId: string, gradeLevel: string | undefined, totalScore: number, classRank: number) => ({
  tenantId: 't', cardId: `c-${enrollmentId}`, enrollmentId, studentId: `s-${enrollmentId}`, schoolId: 's', academicYearId: 'y',
  examId: 'x', status: 'published', isActive: true, totalScore, classRank,
  ...(gradeLevel && { studentIdentity: { legalName: 'N', gradeLevel } }),
  courseScores: [{ courseId: 'm', examCourseId: 'm', rawScore: totalScore, highestInClass: 90, classAverage: 80 }],
});
const cards = [stored('a', '6', 90, 1), stored('b', '7', 80, 2), stored('c', '7', 60, 4), stored('d', undefined, 70, 3)];
const before = JSON.stringify(cards);

const ddb = {
  getClient: async () => ({}),
  getItem: async (_c: unknown, _t: string, key: string) => cards.find((c) => key.endsWith(c.cardId)),
  queryGSI: async () => ({ items: cards, hasMore: false }),
  batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map(({ entityKey }) => ({ entityKey, gradeLevel: '7' }))),
};
const service = new ResultCardsService(ddb as never, {} as never, {} as never);
const context = { tenantId: 't', role: 'TenantAdmin' } as never;

it('lists each card by its position within its grade, finding a missing grade on the enrollment', async () => {
  const { items } = await service.listResultCards({ examId: 'x' } as never, context);
  expect(Object.fromEntries(items.map((c) => [c.enrollmentId, c.classRank]))).toEqual({ a: 1, b: 1, c: 3, d: 2 });
  expect(items.find((c) => c.enrollmentId === 'c')!.courseScores[0]).toMatchObject({ highestInClass: 80, classAverage: 70 });
  expect(JSON.stringify(cards)).toBe(before);
});

it('reads one card the same way', async () => {
  await expect(service.getResultCard('c-b', 'b', context)).resolves.toMatchObject({ classRank: 1 });
});

it('reads missing grades in one batch', async () => {
  ddb.batchGetItems.mockClear();
  await service.listResultCards({ examId: 'x' } as never, context);
  expect(ddb.batchGetItems).toHaveBeenCalledTimes(1);
});

const withExam = (exam: unknown[]) => new ResultCardsService({ ...ddb, queryGSI: async () => ({ items: exam, hasMore: false }) } as never, {} as never, {} as never);
const rankOfC = async (exam: unknown[]) => (await withExam(exam).getResultCard('c-c', 'c', context)).classRank;

it('gives a pupil absent from every paper no position, whatever the card stored', async () => {
  const absent = { ...cards[2]!, courseScores: cards[2]!.courseScores.map((s) => ({ ...s, rawScore: 0, notGraded: true })) };
  await expect(rankOfC([cards[0], cards[1], absent])).resolves.toBeNull();
});

it('leaves a removed card out and counts only the newest of two for one enrollment', async () => {
  const removed = { ...stored('e', '7', 99, 1), isActive: false };
  const older = { ...stored('b', '7', 99, 1), createdAt: '2026-01-01' };
  const newer = { ...stored('b', '7', 50, 1), createdAt: '2026-02-01' };
  await expect(rankOfC([removed, newer, older, cards[2]])).resolves.toBe(1);
});
