import { accessEndInstant, localIsoDate } from './local-date';

describe('accessEndInstant', () => {
  it.each([
    ['Asia/Kathmandu', '2026-12-31', '2026-12-31T18:14:59.999Z'],
    ['America/Chicago', '2026-12-31', '2027-01-01T05:59:59.999Z'],
    ['America/Chicago', '2027-03-14', '2027-03-15T04:59:59.999Z'],
    ['America/Chicago', '2027-11-07', '2027-11-08T05:59:59.999Z'],
  ])('in %s the day %s ends at %s', (zone, day, end) => {
    const stored = accessEndInstant(`${day}T23:59:59.000Z`, zone);
    expect(stored).toBe(end);
    expect(localIsoDate(zone, new Date(stored))).toBe(day);
    expect(localIsoDate(zone, new Date(Date.parse(stored) + 1))).not.toBe(day);
  });

  it('keeps an instant that is not a chosen day', () => {
    expect(accessEndInstant('2026-12-31T12:00:00.000Z', 'Asia/Kathmandu')).toBe('2026-12-31T12:00:00.000Z');
  });

  it('keeps the UTC day when the zone is absent or unknown', () => {
    expect(accessEndInstant('2026-12-31T23:59:59.000Z', undefined)).toBe('2026-12-31T23:59:59.999Z');
    expect(accessEndInstant('2026-12-31T23:59:59Z', 'Not/AZone')).toBe('2026-12-31T23:59:59.999Z');
  });
});
