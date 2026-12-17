import { describe, expect, it } from '@jest/globals';
import { dashboardSummarySchema } from '@aibrains/shared-types';
import { addDraftRun, sortDraftRuns, type DraftRunTally } from './draft-runs';

const draft = (gradeLevel: string | undefined, billingPeriod: string | undefined, grandTotal: number, billingPeriodRange?: string) =>
  ({ gradeLevel, billingPeriod, grandTotal, ...(billingPeriodRange ? { billingPeriodRange } : {}) });

describe('draftTotals.byRun (#1612)', () => {
  it('groups drafts by grade and period, sums exactly, oldest month first then grade order', () => {
    const runs = new Map<string, DraftRunTally>();
    for (const d of [
      draft('10', 'Poush 2083', 0.1, '2083-09-01..2083-09-29'),
      draft('10', 'poush  2083', 0.2, '2083-09-01..2083-09-29'),
      draft('2', 'Poush 2083', 1500, '2083-09-01..2083-09-29'),
      draft('2', 'Mangsir 2083', 1500, '2083-08-01..2083-08-30'),
      draft(undefined, undefined, 700),
    ]) addDraftRun(runs, d);

    expect(sortDraftRuns(runs)).toEqual([
      { gradeLevel: '2', billingPeriod: 'Mangsir 2083', month: '2083-08', count: 1, amount: 1500 },
      { gradeLevel: '2', billingPeriod: 'Poush 2083', month: '2083-09', count: 1, amount: 1500 },
      { gradeLevel: '10', billingPeriod: 'Poush 2083', month: '2083-09', count: 2, amount: 0.3 },
      { gradeLevel: 'Unknown', count: 1, amount: 700 },
    ]);
  });

  it('leaves month out when the period has no known days', () => {
    const runs = new Map<string, DraftRunTally>();
    addDraftRun(runs, draft('5', 'Admission', 2000));
    expect(sortDraftRuns(runs)).toEqual([{ gradeLevel: '5', billingPeriod: 'Admission', count: 1, amount: 2000 }]);
  });

  it('matches the shared contract', () => {
    const runs = new Map<string, DraftRunTally>();
    addDraftRun(runs, draft('5', 'Baisakh 2083', 2000, '2083-01-01..2083-01-31'));
    const parsed = dashboardSummarySchema.shape.draftTotals.parse({ count: 1, amount: 2000, byRun: sortDraftRuns(runs) });
    expect(parsed?.byRun?.[0]).toEqual({ gradeLevel: '5', billingPeriod: 'Baisakh 2083', month: '2083-01', count: 1, amount: 2000 });
  });
});
