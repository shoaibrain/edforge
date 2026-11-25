import { localIsoDate, zonedMidnightUtc } from './local-date';

// 00:30 on 12 November in Kathmandu (UTC+05:45) is still 11 November in UTC.
const KATHMANDU_0030 = new Date('2026-11-11T18:45:00Z');

describe('localIsoDate', () => {
  it('dates 00:30 Kathmandu time by the Kathmandu day', () => {
    expect(localIsoDate('Asia/Kathmandu', KATHMANDU_0030)).toBe('2026-11-12');
  });

  it('keeps the previous day one minute before Kathmandu midnight', () => {
    expect(localIsoDate('Asia/Kathmandu', new Date('2026-11-11T18:14:00Z'))).toBe('2026-11-11');
  });

  it('crosses the month and year boundary on the local day', () => {
    expect(localIsoDate('Asia/Kathmandu', new Date('2026-12-31T18:45:00Z'))).toBe('2027-01-01');
  });

  it('dates a zone behind UTC by its own, earlier day', () => {
    expect(localIsoDate('America/New_York', new Date('2026-11-12T03:00:00Z'))).toBe('2026-11-11');
  });

  it('falls back to the UTC day with no zone', () => {
    expect(localIsoDate(null, KATHMANDU_0030)).toBe('2026-11-11');
    expect(localIsoDate(undefined, KATHMANDU_0030)).toBe('2026-11-11');
  });

  it('falls back to the UTC day for a zone the runtime does not know', () => {
    expect(localIsoDate('Mars/Olympus_Mons', KATHMANDU_0030)).toBe('2026-11-11');
  });
});

describe('zonedMidnightUtc', () => {
  it('is the instant the day begins in Kathmandu', () => {
    expect(zonedMidnightUtc('2026-12-01', 'Asia/Kathmandu')).toBe('2026-11-30T18:15:00.000Z');
  });

  it('follows a daylight-saving zone on each side of the change', () => {
    expect(zonedMidnightUtc('2026-07-01', 'America/New_York')).toBe('2026-07-01T04:00:00.000Z');
    expect(zonedMidnightUtc('2026-12-01', 'America/New_York')).toBe('2026-12-01T05:00:00.000Z');
  });

  it('is the local day for the same instant', () => {
    const due = zonedMidnightUtc('2027-01-01', 'Asia/Kathmandu');
    expect(localIsoDate('Asia/Kathmandu', new Date(due))).toBe('2027-01-01');
    expect(localIsoDate('Asia/Kathmandu', new Date(Date.parse(due) - 1))).toBe('2026-12-31');
  });

  it('falls back to UTC midnight with no zone or an unknown one', () => {
    expect(zonedMidnightUtc('2026-12-01', undefined)).toBe('2026-12-01T00:00:00.000Z');
    expect(zonedMidnightUtc('2026-12-01', 'Mars/Olympus_Mons')).toBe('2026-12-01T00:00:00.000Z');
  });
});
