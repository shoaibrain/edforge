import { coveredDays, hostelStayShare, proRatedPaisa } from './hostel-stay-share';

const JAN = { start: '2027-01-01', end: '2027-01-31' };
const FEB = { start: '2027-02-01', end: '2027-02-28' };

function iso(base: string, plus: number): string {
  return new Date(Date.parse(`${base}T00:00:00Z`) + plus * 86_400_000).toISOString().slice(0, 10);
}

describe('hostel stay share', () => {
  it('bills the whole fee when the stay covers the whole period', () => {
    const share = hostelStayShare(300_000, JAN, [{ from: '2026-06-01' }])!;
    expect(share).toMatchObject({ periodDays: 31, coveredDays: 31, sharePaisa: 300_000, discountPaisa: 0 });
  });

  it('returns null when no stay touches the period', () => {
    expect(hostelStayShare(300_000, JAN, [{ from: '2027-02-01' }])).toBeNull();
    expect(hostelStayShare(300_000, JAN, [{ from: '2026-11-01', to: '2026-12-31' }])).toBeNull();
  });

  it('counts both end days: a stay from the 22nd to the end covers 10 of 31 days', () => {
    const share = hostelStayShare(310_000, JAN, [{ from: '2027-01-22' }])!;
    expect(share.coveredDays).toBe(10);
    expect(share.sharePaisa).toBe(100_000);
    expect(share.discountPaisa).toBe(210_000);
  });

  it('a stay ending mid-period bills the days up to and including its last day', () => {
    const share = hostelStayShare(280_000, FEB, [{ from: '2026-06-01', to: '2027-02-07' }])!;
    expect(share.coveredDays).toBe(7);
    expect(share.sharePaisa).toBe(70_000);
  });

  it('rounds half up in whole paisa', () => {
    expect(proRatedPaisa(100, 1, 3)).toBe(33);
    expect(proRatedPaisa(100, 2, 3)).toBe(67);
    expect(proRatedPaisa(1, 1, 2)).toBe(1);
    expect(proRatedPaisa(0, 5, 31)).toBe(0);
  });

  it('two stays that together fill the period bill exactly the fee, however they split', () => {
    for (const fee of [1, 3333, 100_001, 999_999, 1_234_567]) {
      for (let cut = 0; cut < 30; cut++) {
        const stays = [{ from: '2026-01-01', to: iso(JAN.start, cut) }, { from: iso(JAN.start, cut + 1) }];
        const share = hostelStayShare(fee, JAN, stays)!;
        expect(share.sharePaisa).toBe(fee);
        expect(share.discountPaisa).toBe(0);
      }
    }
  });

  it('a gap between two stays is not billed, and the shares never exceed the fee', () => {
    const share = hostelStayShare(310_000, JAN, [{ from: '2027-01-01', to: '2027-01-10' }, { from: '2027-01-21' }])!;
    expect(share.coveredDays).toBe(21);
    expect(share.sharePaisa).toBe(210_000);
  });

  it('counts overlapping windows once', () => {
    expect(coveredDays(JAN, [{ from: '2027-01-01', to: '2027-01-20' }, { from: '2027-01-10', to: '2027-01-25' }])).toBe(25);
  });

  it('reconciles for every window of every period length: 0 <= share <= fee, monotonic, discount = fee - share', () => {
    for (const periodDays of [28, 29, 30, 31, 90, 92, 365]) {
      const period = { start: '2027-01-01', end: iso('2027-01-01', periodDays - 1) };
      for (const fee of [1, 7, 99_999, 450_050]) {
        let last = -1;
        for (let d = 1; d <= periodDays; d++) {
          const share = hostelStayShare(fee, period, [{ from: iso(period.start, periodDays - d) }])!;
          expect(share.coveredDays).toBe(d);
          expect(share.sharePaisa).toBeGreaterThanOrEqual(last);
          expect(share.sharePaisa).toBeLessThanOrEqual(fee);
          expect(share.sharePaisa + share.discountPaisa).toBe(fee);
          last = share.sharePaisa;
        }
        expect(last).toBe(fee);
      }
    }
  });

  it('is the same answer every time (idempotent)', () => {
    const stays = [{ from: '2027-01-09', to: '2027-01-30' }];
    expect(hostelStayShare(123_457, JAN, stays)).toEqual(hostelStayShare(123_457, JAN, stays));
  });

  it('refuses nonsense instead of billing it', () => {
    expect(() => proRatedPaisa(-1, 1, 31)).toThrow(RangeError);
    expect(() => proRatedPaisa(1.5, 1, 31)).toThrow(RangeError);
    expect(() => proRatedPaisa(100, 32, 31)).toThrow(RangeError);
    expect(() => hostelStayShare(100, { start: '2027-02-01', end: '2027-01-01' }, [{ from: '2027-01-15' }])).toThrow(RangeError);
    expect(() => coveredDays(JAN, [{ from: 'nope' }])).toThrow(RangeError);
  });
});
