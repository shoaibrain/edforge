import { reminderOf } from './reminder';
import { followUpOf } from './follow-up';

const facts = (o: any = {}) => ({ account: { studentId: 's', totalPaid: 0 }, balance: 6000, previousDues: 0, overdue: 0, age: {}, openInvoices: 1, ...o }) as any;
const plan = (state: string, instalments: any[]) => ({ id: 'p', state, instalments }) as any;
const today = '2027-01-10';

describe('reminderOf', () => {
  it('offers nothing when the account owes nothing or was reminded in the last week', () => {
    expect(reminderOf(facts({ balance: 0, overdue: 100 }), today)).toBeUndefined();
    expect(reminderOf(facts({ overdue: 100 }), today, { states: new Map(), lastNotice: { sentAt: '2027-01-06T00:00:00Z', channel: 'whatsapp' } })).toBeUndefined();
    expect(reminderOf(facts({ overdue: 100 }), today, { states: new Map(), lastNotice: { sentAt: '2027-01-02T00:00:00Z', channel: 'whatsapp' } })).toMatchObject({ kind: 'OVERDUE' });
  });
  it('a plain overdue account is asked for what is overdue, never more than it owes', () => {
    expect(reminderOf(facts({ overdue: 2500 }), today)).toEqual({ kind: 'OVERDUE', amount: 2500 });
    expect(reminderOf(facts({ balance: 1000, overdue: 2500 }), today)).toEqual({ kind: 'OVERDUE', amount: 1000 });
  });
  it('a late instalment asks for the running total still unpaid, before a broken promise', () => {
    const p = plan('broken', [{ state: 'late', dueDate: '2027-01-02', amount: 3000, owed: 2000 }, { state: 'upcoming', dueDate: '2027-02-02', amount: 3000, owed: 5000 }]);
    const c = { states: new Map(), promise: { id: 'x', amount: 900, promisedDate: '2027-01-01', state: 'broken' as const } };
    expect(reminderOf(facts({ overdue: 100 }), today, c, p)).toEqual({ kind: 'INSTALMENT_LATE', amount: 2000, dueDate: '2027-01-02' });
    expect(reminderOf(facts({ overdue: 100 }), today, c)).toEqual({ kind: 'PROMISE_BROKEN', amount: 900, dueDate: '2027-01-01' });
  });
  it('an instalment due today or within 3 days is a heads-up; a family on a healthy plan is not chased for overdue', () => {
    const soon = plan('active', [{ state: 'upcoming', dueDate: '2027-01-13', amount: 3000, owed: 3000 }]);
    expect(reminderOf(facts({ overdue: 500 }), today, undefined, soon)).toEqual({ kind: 'INSTALMENT_DUE', amount: 3000, dueDate: '2027-01-13' });
    const far = plan('active', [{ state: 'upcoming', dueDate: '2027-01-14', amount: 3000, owed: 3000 }]);
    expect(reminderOf(facts({ overdue: 500 }), today, undefined, far)).toBeUndefined();
  });
});

describe('followUpOf with a plan', () => {
  it('a broken plan raises the score and a healthy plan lowers it', () => {
    const f = facts({ overdue: 100, oldestDaysLate: 40 });
    const base = followUpOf(f, today, 0, false).score;
    expect(followUpOf(f, today, 0, false, undefined, plan('broken', [])).score).toBe(base + 25);
    expect(followUpOf(f, today, 0, false, undefined, plan('active', [])).score).toBe(base - 20);
    expect(followUpOf(f, today, 0, false, undefined, plan('completed', [])).score).toBe(base);
  });
  it('a family on both an agreement and a healthy plan gets the larger reduction once', () => {
    const f = facts({ overdue: 100, oldestDaysLate: 40 });
    const base = followUpOf(f, today, 0, false).score;
    const r = followUpOf(f, today, 0, true, undefined, plan('active', []));
    expect(r.score).toBe(Math.max(0, base - 25));
    expect(r.reasons.map((x) => x.code)).not.toContain('ON_PLAN');
  });
});
