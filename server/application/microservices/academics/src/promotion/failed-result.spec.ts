import { describe, expect, it } from '@jest/globals';
import { finalCards } from './failed-result';

describe('finalCards', () => {
  it.each([
    ['open', ['released']],
    ['held', ['released']],
    ['released', ['released', 'in-run']],
  ])('counts a card of a %s publish run only once it is released', async (state, expected) => {
    const ddb: any = {
      query: async () => ({
        items: [
          { cardId: 'released', status: 'published', schoolId: 's1', examId: 'e1' },
          { cardId: 'in-run', status: 'published', schoolId: 's1', examId: 'e1', publishRunId: 'r1' },
        ],
        hasMore: false,
      }),
      getItem: async () => ({ runId: 'r1', state }),
    };
    const cards = await finalCards(ddb, {} as never, 't1', 'en1');
    expect(cards.filter((c) => c.status === 'published').map((c) => c.cardId)).toEqual(expected);
  });
});
