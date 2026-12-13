import { associationCoversDate } from './roster-as-of';

describe('associationCoversDate (#1664)', () => {
  const base = { isActive: true, enrolledAt: '2026-04-14T05:00:00Z' };

  it('starts on beginDate when a move set it, else the day the row was written', () => {
    expect(associationCoversDate(base, '2026-04-13')).toBe(false);
    expect(associationCoversDate(base, '2026-04-14')).toBe(true);
    expect(associationCoversDate({ ...base, beginDate: '2026-04-01' }, '2026-04-01')).toBe(true);
  });

  it('an ended association covers its last day; a moved one hands that day to the new classroom', () => {
    const ended = { ...base, isActive: false, endDate: '2026-06-10' };
    expect(associationCoversDate(ended, '2026-06-10')).toBe(true);
    expect(associationCoversDate(ended, '2026-06-11')).toBe(false);
    expect(associationCoversDate({ ...ended, dropReason: 'moved' }, '2026-06-10')).toBe(false);
    expect(associationCoversDate({ ...ended, dropReason: 'moved' }, '2026-06-09')).toBe(true);
  });

  it('a legacy ended row without endDate ends before the day it was dropped; with neither it covers nothing', () => {
    const legacy = { ...base, isActive: false, droppedAt: '2026-06-10T09:00:00Z' };
    expect(associationCoversDate(legacy, '2026-06-09')).toBe(true);
    expect(associationCoversDate(legacy, '2026-06-10')).toBe(false);
    expect(associationCoversDate({ ...base, isActive: false }, '2026-05-01')).toBe(false);
  });

  it('a string isActive is live', () => {
    expect(associationCoversDate({ ...base, isActive: 'true' }, '2026-05-01')).toBe(true);
  });
});
