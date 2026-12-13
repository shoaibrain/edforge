import { isLive, sectionOpenOn, sectionOperational } from './section-operational';

describe('section-operational (#1664)', () => {
  const open = { courseId: 'c1', isActive: true };
  const closed = { ...open, status: 'closed' as const, endDate: '2026-12-05' };

  it('needs a course and a live flag', () => {
    expect(sectionOperational(open)).toBe(true);
    expect(sectionOperational({ ...open, courseId: undefined })).toBe(false);
    expect(sectionOperational({ ...open, isActive: false })).toBe(false);
    expect(sectionOperational({ ...open, isActive: 'false' })).toBe(false);
    expect(sectionOperational({ ...open, isActive: 'true' })).toBe(true);
  });

  it('operational surfaces leave out a closed classroom', () => {
    expect(sectionOperational(closed)).toBe(false);
  });

  it('a past-day report keeps a closed classroom through its last day, inclusive', () => {
    expect(sectionOpenOn(closed, '2026-12-05')).toBe(true);
    expect(sectionOpenOn(closed, '2026-12-06')).toBe(false);
    expect(sectionOpenOn({ ...closed, endDate: undefined }, '2026-12-01')).toBe(false);
    expect(sectionOpenOn({ ...open, courseId: undefined }, '2026-12-01')).toBe(false);
  });

  it('reads only true and the string true as live', () => {
    expect([true, 'true', false, 'false', undefined, 1].map(isLive)).toEqual([true, true, false, false, false, false]);
  });
});
