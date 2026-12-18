import { inQuietHours } from './quiet-hours';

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
