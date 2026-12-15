import { dailyCollections } from './daily-collections';

const pay = (day: string, amount: number, method: 'cash' | 'bank' | 'cheque' | 'wallet' = 'cash') => ({ day, amount, method });

describe('dailyCollections', () => {
  it('has one entry per day, zero days included, up to today', () => {
    const r = dailyCollections([pay('2083-01-02', 500)], '2083-01-01', '2083-01-31', '2083-01-04');
    expect(r.map((d) => d.date)).toEqual(['2083-01-01', '2083-01-02', '2083-01-03', '2083-01-04']);
    expect(r.map((d) => d.collected)).toEqual([0, 500, 0, 0]);
  });

  it('adds up a day by method without float drift', () => {
    const r = dailyCollections([pay('2083-01-01', 0.1), pay('2083-01-01', 0.2), pay('2083-01-01', 100, 'bank')], '2083-01-01', '2083-01-01', '2083-01-10');
    expect(r).toEqual([{ date: '2083-01-01', collected: 100.3, paymentCount: 3, byMethod: { cash: 0.3, bank: 100, cheque: 0, wallet: 0 } }]);
  });

  it('runs to the end of a finished month and ignores payments outside the range', () => {
    const r = dailyCollections([pay('2082-12-31', 9), pay('2083-01-03', 7)], '2083-01-01', '2083-01-03', '2083-02-10');
    expect(r).toHaveLength(3);
    expect(r.reduce((s, d) => s + d.collected, 0)).toBe(7);
  });

  it('is empty for a month that has not started or a range longer than a month', () => {
    expect(dailyCollections([], '2083-02-01', '2083-02-30', '2083-01-15')).toEqual([]);
    expect(dailyCollections([], '2083-01-01', '2083-06-30', '2083-12-31')).toEqual([]);
  });
});
