import { reminderOf } from '../../student-accounts/reminder';
import { schoolDayOfStored } from './school-days';

describe('schoolDayOfStored', () => {
  it('keeps a day that was entered by hand, west of UTC too', () => {
    expect(schoolDayOfStored('2026-10-15', 'America/Chicago')).toBe('2026-10-15');
  });

  it("reads a recorded instant on the school's clock", () => {
    expect(schoolDayOfStored('2026-10-16T02:00:00Z', 'America/Chicago')).toBe('2026-10-15');
    expect(schoolDayOfStored('2026-10-14T19:15:00Z', 'Asia/Kathmandu')).toBe('2026-10-15');
  });

  it('counts the quiet days after a reminder from the school day it was sent', () => {
    const facts = { balance: 100, overdue: 100 } as any;
    // Sent at 1 AM on the 8th in Kathmandu, which is still the 7th in UTC.
    const collection = { lastNotice: { sentAt: '2026-10-07T19:15:00Z', channel: 'phone' } } as any;
    // Seven quiet days from the 8th: still quiet on the 14th.
    expect(reminderOf(facts, '2026-10-14', collection, undefined, 'Asia/Kathmandu')).toBeUndefined();
    expect(reminderOf(facts, '2026-10-14', collection, undefined, 'UTC')).toBeDefined();
  });
});
