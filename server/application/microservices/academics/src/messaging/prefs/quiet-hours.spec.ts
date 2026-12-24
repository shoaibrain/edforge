import { inQuietHours, quietHoursEnd } from './quiet-hours';

const at = (iso: string) => new Date(iso);

describe('inQuietHours', () => {
  it('handles a window that crosses midnight, in the school\'s own time zone', () => {
    const q = { start: '21:00', end: '06:30' };
    // Kathmandu is UTC+5:45: 16:00Z is 21:45 there, 01:00Z is 06:45.
    expect(inQuietHours(q, 'Asia/Kathmandu', at('2026-12-17T16:00:00Z'))).toBe(true);
    expect(inQuietHours(q, 'Asia/Kathmandu', at('2026-12-17T00:00:00Z'))).toBe(true);
    expect(inQuietHours(q, 'Asia/Kathmandu', at('2026-12-17T01:00:00Z'))).toBe(false);
    expect(inQuietHours(q, 'Asia/Kathmandu', at('2026-12-17T08:00:00Z'))).toBe(false);
    expect(inQuietHours(q, 'UTC', at('2026-12-17T16:00:00Z'))).toBe(false);
  });

  it('handles a same-day window and treats the end as open', () => {
    const q = { start: '13:00', end: '14:00' };
    expect(inQuietHours(q, 'UTC', at('2026-12-17T13:00:00Z'))).toBe(true);
    expect(inQuietHours(q, 'UTC', at('2026-12-17T13:59:00Z'))).toBe(true);
    expect(inQuietHours(q, 'UTC', at('2026-12-17T14:00:00Z'))).toBe(false);
  });

  it('is never quiet with no window, an empty window, no zone or a bad zone', () => {
    const now = at('2026-12-17T22:00:00Z');
    expect(inQuietHours(null, 'UTC', now)).toBe(false);
    expect(inQuietHours({ start: '09:00', end: '09:00' }, 'UTC', now)).toBe(false);
    expect(inQuietHours({ start: '21:00', end: '06:00' }, undefined, now)).toBe(false);
    expect(inQuietHours({ start: '21:00', end: '06:00' }, 'Not/AZone', now)).toBe(false);
  });
});

describe('quietHoursEnd (#2370)', () => {
  it('is when the window ends on the school\'s clock, across midnight too', () => {
    const q = { start: '21:00', end: '06:30' };
    // 16:00Z is 21:45 in Kathmandu; 06:30 there is 00:45Z the next day.
    expect(quietHoursEnd(q, 'Asia/Kathmandu', at('2026-12-17T16:00:20Z'))).toEqual(at('2026-12-18T00:45:00Z'));
    expect(quietHoursEnd({ start: '13:00', end: '14:00' }, 'UTC', at('2026-12-17T13:10:00Z'))).toEqual(at('2026-12-17T14:00:00Z'));
  });

  it('is undefined outside quiet hours or with no window', () => {
    expect(quietHoursEnd({ start: '13:00', end: '14:00' }, 'UTC', at('2026-12-17T15:00:00Z'))).toBeUndefined();
    expect(quietHoursEnd(null, 'UTC', at('2026-12-17T15:00:00Z'))).toBeUndefined();
  });
});
