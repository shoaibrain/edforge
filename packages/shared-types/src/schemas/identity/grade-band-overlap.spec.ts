import { reportingBandOverlaps } from './grade-levels';
import { updateSchoolGradeLevelsSchema } from './school.schema';

describe('reportingBandOverlaps (ACAD-2.B09)', () => {
  it('finds a reporting band enabled beside labels that report as it', () => {
    expect(reportingBandOverlaps(['ECD', 'PG', 'NUR', 'PPC', 'LKG', 'UKG', '1'])).toEqual([
      { band: 'ECD', labels: ['ECD', 'PG', 'NUR'] },
      { band: 'PPC', labels: ['PPC', 'LKG', 'UKG'] },
    ]);
    expect(reportingBandOverlaps(['PPC', 'UKG'])).toEqual([{ band: 'PPC', labels: ['PPC', 'UKG'] }]);
  });

  it('accepts labels without their band, a band alone, and ordinary grades', () => {
    expect(reportingBandOverlaps(['PG', 'NUR', 'LKG', 'UKG', '1', '2'])).toEqual([]);
    expect(reportingBandOverlaps(['ECD', 'PPC', '1'])).toEqual([]);
    expect(reportingBandOverlaps([])).toEqual([]);
  });

  it('the grade-levels body may confirm an overlap', () => {
    expect(updateSchoolGradeLevelsSchema.safeParse({ enabledGradeLevels: ['ECD', 'PG'], confirmBandOverlap: true }).success).toBe(true);
  });
});
