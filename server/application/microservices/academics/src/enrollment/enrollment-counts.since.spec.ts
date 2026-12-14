import { describe, expect, it } from '@jest/globals';
import { summariseEnrollments } from './enrollment-counts';

const row = (enrollmentDate: string) => ({ status: 'enrolled', gradeLevel: '5', enrollmentDate }) as any;

describe('summariseEnrollments recent window (#1612)', () => {
  const items = [row('2026-12-01'), row('2026-10-20'), row('2026-08-01')];
  const now = new Date('2026-12-14T00:00:00Z');

  it('defaults to the last 30 days', () => {
    expect(summariseEnrollments(items, now).recentEnrollments).toBe(1);
  });

  it('counts joiners since a chosen date such as the term start', () => {
    expect(summariseEnrollments(items, now, '2026-10-01').recentEnrollments).toBe(2);
    expect(summariseEnrollments(items, now, '2026-07-01').recentEnrollments).toBe(3);
  });
});
