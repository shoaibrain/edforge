import { localIsoDate } from './local-date';

describe('localIsoDate', () => {
  const earlyKathmandu = new Date('2026-11-20T20:30:00.000Z'); // 02:15 on 21 November in Kathmandu

  it('is the school day in the tenant timezone, not the UTC day', () => {
    expect(localIsoDate('Asia/Kathmandu', earlyKathmandu)).toBe('2026-11-21');
    expect(localIsoDate('UTC', earlyKathmandu)).toBe('2026-11-20');
  });

  it('falls back to the UTC day when the zone is absent or unknown', () => {
    expect(localIsoDate(undefined, earlyKathmandu)).toBe('2026-11-20');
    expect(localIsoDate('Not/AZone', earlyKathmandu)).toBe('2026-11-20');
  });
});
