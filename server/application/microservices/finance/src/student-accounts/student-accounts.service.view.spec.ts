import { StudentAccountsService, usesAccountView } from './student-accounts.service';
import { parseRankingQuery } from './student-accounts.controller';

const ctx = { tenantId: 't', userId: 'u', role: 'TenantAdmin', jwtToken: 'j' } as any;
const S = 'school-a';
const ent = (studentId: string, o: Record<string, unknown> = {}) => ({
  studentId, schoolId: S, accountId: `acc-${studentId}`, studentName: studentId.toUpperCase(), balance: 0, totalPaid: 0, lastPaymentDate: null, ...o,
});
const inv = (studentId: string, dueDate: string, amountDue: number) => ({ studentId, schoolId: S, status: 'issued', amountDue, dueDate });

function build(invoices: any[] = []) {
  const accounts = [
    ent('a', { balance: 1000, totalPaid: 10 }), ent('b', { balance: 500 }), ent('c', { balance: -200, totalPaid: 300 }),
  ];
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async (_c: any, _i: string, _pk: string, prefix: string) => {
      if (prefix === 'BILLING_ACCOUNT') return { items: accounts };
      if (prefix.startsWith('INVOICE#issued')) return { items: invoices };
      return { items: [] };
    }),
  };
  const identity: any = {
    getStudentDirectoryBySchool: jest.fn().mockResolvedValue(new Map([
      ['a', { fullName: 'Aahil Ansari', gradeLevel: '3', studentNumber: 'N1', status: 'active' }],
      ['b', { fullName: 'Bina Ansari', gradeLevel: '5', studentNumber: 'N2', status: 'active' }],
      ['c', { fullName: 'Chhavi Rai', gradeLevel: '5', studentNumber: 'N3', status: 'active' }],
    ])),
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
    listFamilies: jest.fn().mockResolvedValue([{ id: 'fam-1', name: 'Ansari', memberStudentIds: ['a', 'b'] }, { id: 'fam-2', name: 'Rai', memberStudentIds: ['c'] }]),
  };
  return { service: new StudentAccountsService(ddb, identity), ddb, identity };
}

describe('student accounts report views', () => {
  const today = new Date().toISOString().slice(0, 10);
  const longAgo = '2020-01-01';

  it('summary carries owed, age, byGrade, advances and counts', async () => {
    const { service } = build([inv('a', longAgo, 1000), inv('b', today, 500)]);
    const s = await service.getSummary(S, ctx);
    expect(s.owed).toMatchObject({ total: 1500, notDue: 500, d60plus: 1000 });
    expect(s.advances).toEqual({ amount: 200, accounts: 1 });
    expect(s.byGrade).toEqual([{ gradeLevel: '3', owed: 1000, late: 1000 }, { gradeLevel: '5', owed: 500, late: 0 }]);
    expect(s.accounts).toMatchObject({ total: 3, owes: 2, late: 1, over60: 1, owesNeverPaid: 1, nothingOwed: 1 });
  });

  it('summary keeps its totals and leaves the age figures out when the invoices cannot be read', async () => {
    const { service, ddb } = build();
    const real = ddb.queryGSI.getMockImplementation();
    ddb.queryGSI.mockImplementation(async (c: any, i: string, pk: string, prefix: string, ...rest: any[]) => {
      if (prefix.startsWith('INVOICE#')) throw new Error('boom');
      return real(c, i, pk, prefix, ...rest);
    });
    const s = await service.getSummary(S, ctx);
    expect(s.totalOutstanding).toBe(1500);
    expect(s.owed).toBeUndefined();
  });

  it('routes filters and new sorts to the account view, the old rankings not', () => {
    expect(usesAccountView({ late: true })).toBe(true);
    expect(usesAccountView({ sort: 'lastPayment' })).toBe(true);
    expect(usesAccountView({ sort: 'daysLate' })).toBe(false);
    expect(usesAccountView({})).toBe(false);
  });

  it('lists late accounts sorted by owed with the row figures, paged', async () => {
    const { service } = build([inv('a', longAgo, 1000), inv('b', longAgo, 500)]);
    const page1 = await service.list(S, ctx, { late: true, sort: 'owed', limit: 1 });
    expect(page1.items.map((a) => a.studentId)).toEqual(['a']);
    expect(page1.items[0]).toMatchObject({ overdue: 1000, familyId: 'fam-1', familyName: 'Ansari', studentNumber: 'N1' });
    expect(page1.items[0].oldestDaysLate).toBeGreaterThan(60);
    expect(page1.hasMore).toBe(true);
    const page2 = await service.list(S, ctx, { late: true, sort: 'owed', limit: 1, cursor: page1.lastEvaluatedKey });
    expect(page2.items.map((a) => a.studentId)).toEqual(['b']);
    expect(page2.hasMore).toBe(false);
  });

  it('answers every matching account at once when a server read asks unpaged', async () => {
    const { service } = build([inv('a', longAgo, 1000), inv('b', longAgo, 500)]);
    const all = await service.list(S, ctx, { sort: 'owed', minDaysLate: 31, limit: 1, unpaged: true });
    expect(all.items.map((a) => a.studentId)).toEqual(['a', 'b']);
    expect(all.hasMore).toBe(false);
  });

  it('ranks by follow-up score and puts the reasons on each row', async () => {
    const { service } = build([inv('a', longAgo, 1000), inv('b', longAgo, 500)]);
    expect(usesAccountView({ sort: 'followUp' })).toBe(true);
    const r = await service.list(S, ctx, { sort: 'followUp' });
    const [first, second] = r.items;
    expect(first.followUp?.score).toBeGreaterThanOrEqual(second.followUp?.score ?? 0);
    expect(first.followUp?.reasons.map((x) => x.code)).toContain('DAYS_LATE');
    expect(r.items.find((a) => a.studentId === 'c')?.followUp).toEqual({ priority: 'none', score: 0, reasons: [] });
  });

  it('filters by family, grade and never paid', async () => {
    const { service } = build();
    expect((await service.list(S, ctx, { familyId: 'fam-1' })).items.map((a) => a.studentId)).toEqual(['a', 'b']);
    expect((await service.list(S, ctx, { gradeLevel: '5', neverPaid: true })).items.map((a) => a.studentId)).toEqual(['b']);
  });

  it('answers partial with no rows when the invoices cannot be read', async () => {
    const { service, ddb } = build();
    ddb.queryGSI.mockImplementation(async (_c: any, _i: string, _pk: string, prefix: string) => {
      if (prefix === 'BILLING_ACCOUNT') return { items: [ent('a')] };
      throw new Error('boom');
    });
    expect(await service.list(S, ctx, { late: true })).toMatchObject({ items: [], partial: true });
  });

  it('families view lists each family with member balances', async () => {
    const { service } = build();
    const out = await service.familiesView(S, ctx);
    expect(out.items).toEqual([
      { familyId: 'fam-1', name: 'Ansari', owed: 1500, members: [
        { studentId: 'a', name: 'Aahil Ansari', gradeLevel: '3', owed: 1000 }, { studentId: 'b', name: 'Bina Ansari', gradeLevel: '5', owed: 500 }] },
      { familyId: 'fam-2', name: 'Rai', owed: 0, members: [{ studentId: 'c', name: 'Chhavi Rai', gradeLevel: '5', owed: 0 }] },
    ]);
  });

  it('parses the filter query and rejects a bad sort', () => {
    expect(parseRankingQuery({ late: 'true', gradeLevel: '2', onAgreement: 'false', sort: 'owed' })).toMatchObject({ late: 'true', gradeLevel: '2', sort: 'owed' });
    expect(() => parseRankingQuery({ sort: 'bogus' })).toThrow();
  });
});
