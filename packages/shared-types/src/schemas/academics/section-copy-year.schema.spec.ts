import { copyYearSchema, copyYearUndoSchema } from './section-copy-year.schema';
import { yearDuesQuerySchema } from '../finance/year-dues.schema';

const a = '11111111-1111-4111-8111-111111111111';
const b = '22222222-2222-4222-8222-222222222222';

describe('copy-year and year-dues contracts', () => {
  it('defaults copy-year to a dry run and needs picks for a real copy', () => {
    expect(copyYearSchema.parse({ schoolId: a, fromYearId: a, toYearId: b }).dryRun).toBe(true);
    expect(copyYearSchema.safeParse({ schoolId: a, fromYearId: a, toYearId: b, dryRun: false }).success).toBe(false);
    expect(copyYearSchema.safeParse({ schoolId: a, fromYearId: a, toYearId: a }).success).toBe(false);
  });

  it('needs at least one section to undo', () => {
    expect(copyYearUndoSchema.safeParse({ schoolId: a, toYearId: b, sectionIds: [] }).success).toBe(false);
  });

  it('coerces the year-dues query limit and bounds it', () => {
    expect(yearDuesQuerySchema.parse({ academicYear: '2082', limit: '2' }).limit).toBe(2);
    expect(yearDuesQuerySchema.parse({ academicYear: '2082' }).limit).toBe(100);
    expect(yearDuesQuerySchema.safeParse({ academicYear: '2082', limit: '501' }).success).toBe(false);
  });
});
