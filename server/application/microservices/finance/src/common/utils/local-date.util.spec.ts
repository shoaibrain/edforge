import { isValidTimeZone, localIsoDate } from './local-date.util';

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

describe('isValidTimeZone', () => {
  it('accepts IANA names', () => {
    expect(isValidTimeZone('Asia/Kathmandu')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
  });

  it('rejects anything else', () => {
    expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone(undefined)).toBe(false);
    expect(isValidTimeZone(545)).toBe(false);
  });
});
