import {
  bsToGregorian,
  mapAdDateToNextBsYear,
  mapAdDateToNextGregorianYear,
} from '../bikram-sambat';

describe('RO-01a academic-year rollover date mapping', () => {
  describe('mapAdDateToNextBsYear', () => {
    it('maps BS 2083 Poush 30 to BS 2084 Poush 29 (clamped and month-end preserved)', () => {
      const poush30_2083 = bsToGregorian(2083, 9, 30); // 2027-01-14
      const poush29_2084 = bsToGregorian(2084, 9, 29); // 2028-01-14

      const withMonthEnd = mapAdDateToNextBsYear(poush30_2083, { preserveMonthEnd: true });
      expect(withMonthEnd).toEqual({
        sourceAd: '2027-01-14',
        targetAd: poush29_2084,
        sourceBs: '2083/09/30',
        targetBs: '2084/09/29',
        clamped: true,
        monthEndPreserved: true,
      });

      const withoutMonthEnd = mapAdDateToNextBsYear(poush30_2083, { preserveMonthEnd: false });
      expect(withoutMonthEnd).toEqual({
        sourceAd: '2027-01-14',
        targetAd: poush29_2084,
        sourceBs: '2083/09/30',
        targetBs: '2084/09/29',
        clamped: true,
        monthEndPreserved: false,
      });
    });

    it('expands a shorter source month-end to the longer target month-end when preserveMonthEnd is true (Magh 29 2083 -> Magh 30 2084)', () => {
      const magh29_2083 = bsToGregorian(2083, 10, 29);
      const magh30_2084 = bsToGregorian(2084, 10, 30);

      const mapped = mapAdDateToNextBsYear(magh29_2083, { preserveMonthEnd: true });
      expect(mapped.sourceBs).toBe('2083/10/29');
      expect(mapped.targetBs).toBe('2084/10/30');
      expect(mapped.targetAd).toBe(magh30_2084);
      expect(mapped.clamped).toBe(false);
      expect(mapped.monthEndPreserved).toBe(true);
    });

    it('maps full BS 2083 year boundaries cleanly to contiguous BS 2084 boundaries', () => {
      const start = mapAdDateToNextBsYear('2026-04-14', { preserveMonthEnd: false });
      const end = mapAdDateToNextBsYear('2027-04-13', { preserveMonthEnd: true });

      expect(start.sourceBs).toBe('2083/01/01');
      expect(start.targetBs).toBe('2084/01/01');
      expect(start.targetAd).toBe('2027-04-14');

      expect(end.sourceBs).toBe('2083/12/30');
      expect(end.targetBs).toBe('2084/12/30');
      expect(end.targetAd).toBe('2028-04-12');
      expect(end.monthEndPreserved).toBe(true);
    });
  });

  describe('mapAdDateToNextGregorianYear', () => {
    it('clamps leap day Feb 29 -> Feb 28 in a non-leap target year', () => {
      const mapped = mapAdDateToNextGregorianYear('2028-02-29', { preserveMonthEnd: true });
      expect(mapped).toEqual({
        sourceAd: '2028-02-29',
        targetAd: '2029-02-28',
        clamped: true,
        monthEndPreserved: true,
      });
    });

    it('expands Feb 28 -> Feb 29 when rolling into a leap year with preserveMonthEnd', () => {
      const mapped = mapAdDateToNextGregorianYear('2027-02-28', { preserveMonthEnd: true });
      expect(mapped).toEqual({
        sourceAd: '2027-02-28',
        targetAd: '2028-02-29',
        clamped: false,
        monthEndPreserved: true,
      });
    });
  });
});
