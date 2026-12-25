import { groupYearDues, parseYearDuesQuery, yearDuesProposal } from './year-dues';

const SCHOOL = 's1';
const YEAR_ID = '33333333-3333-4333-8333-333333333333';
const inv = (n: number, extra: Record<string, unknown>) => ({
  invoiceId: `i${n}`, invoiceNumber: `INV-${n}`, studentId: 'st1', studentName: 'Sita', schoolId: SCHOOL,
  status: 'issued', amountDue: 100, dueDate: '2026-03-01', academicYear: '2082', ...extra,
}) as never;

describe('year dues proposal (#1944 ROLL-3)', () => {
  it('splits each student into the closing year and other years, most owed first, skipping paid and other schools', () => {
    const out = groupYearDues([
      inv(1, { amountDue: 300.5 }),
      inv(2, { academicYear: '2081', amountDue: 50 }),
      inv(3, { studentId: 'st2', studentName: 'Hari', amountDue: 1000, dueDate: '2026-02-01T00:00:00Z', status: 'overdue' }),
      inv(4, { studentId: 'st2', amountDue: 20, academicYear: YEAR_ID, dueDate: '2026-01-01' }),
      inv(5, { studentId: 'st3', amountDue: 0 }),
      inv(6, { studentId: 'st4', status: 'paid' }),
      inv(7, { studentId: 'st5', schoolId: 'other' }),
      inv(8, { studentId: 'st6', academicYear: '2081' }),
      inv(9, { studentId: 'st7', status: 'draft' }),
    ], SCHOOL, { academicYear: ' 2082 ', academicYearId: YEAR_ID });
    expect(out.map((s) => [s.studentId, s.yearDue, s.otherYearsDue])).toEqual([['st2', 1020, 0], ['st1', 300.5, 50]]);
    expect(out[0].invoices.map((i) => [i.invoiceId, i.dueDate])).toEqual([['i4', '2026-01-01'], ['i3', '2026-02-01']]);
    expect(out[0].studentName).toBe('Hari');
  });

  it('validates the query', () => {
    expect(() => parseYearDuesQuery({})).toThrow();
    expect(() => parseYearDuesQuery({ academicYear: '2082', academicYearId: 'x' })).toThrow();
    expect(() => parseYearDuesQuery({ academicYear: '2082', limit: '501' })).toThrow();
    expect(() => parseYearDuesQuery({ academicYear: '2082', cursor: 'abc' })).toThrow();
    expect(parseYearDuesQuery({ academicYear: '2082', limit: '2', cursor: '4' })).toEqual({ academicYear: '2082', limit: 2, cursor: '4' });
    expect(parseYearDuesQuery({ academicYear: '2082' }).limit).toBe(100);
  });

  it('reads the three open statuses of the school, writes nothing, and pages by students', async () => {
    const rows: Record<string, unknown[]> = {
      issued: [inv(1, { studentId: 'a', amountDue: 10 }), inv(2, { studentId: 'b', amountDue: 30 })],
      partially_paid: [inv(3, { studentId: 'c', status: 'partially_paid', amountDue: 20 })],
      overdue: [],
    };
    const queried: string[] = [];
    const ddb = {
      getClient: jest.fn(async () => ({})),
      queryGSI: jest.fn(async (_c: unknown, index: string, _pk: string, sk: string) => {
        queried.push(`${index}:${sk}`);
        return { items: rows[sk.split('#')[1]] ?? [] };
      }),
    };
    const context = { tenantId: 't1', jwtToken: 'j' } as never;
    const first = await yearDuesProposal(ddb as never, context, SCHOOL, { academicYear: '2082', limit: 2 });
    expect(queried.sort()).toEqual(['GSI1:INVOICE#issued#', 'GSI1:INVOICE#overdue#', 'GSI1:INVOICE#partially_paid#']);
    expect(first).toMatchObject({ writes: 'none', totals: { students: 3, yearDue: 60, invoices: 3 }, nextCursor: '2' });
    expect(first.items.map((s) => s.studentId)).toEqual(['b', 'c']);
    const second = await yearDuesProposal(ddb as never, context, SCHOOL, { academicYear: '2082', limit: 2, cursor: '2' });
    expect(second.items.map((s) => s.studentId)).toEqual(['a']);
    expect(second.nextCursor).toBeUndefined();
  });

  it('refuses rather than reporting short figures past the read ceiling', async () => {
    const ddb = {
      getClient: jest.fn(async () => ({})),
      queryGSI: jest.fn(async () => ({ items: [], lastEvaluatedKey: 'more' })),
    };
    await expect(yearDuesProposal(ddb as never, { tenantId: 't1' } as never, SCHOOL, { academicYear: '2082' }))
      .rejects.toMatchObject({ response: { code: 'YEAR_DUES_TOO_MANY_OPEN_INVOICES' } });
  });
});

describe('dues of a renamed year', () => {
  const row = (academicYear: string) => ({
    invoiceId: academicYear, invoiceNumber: academicYear, studentId: 'st', schoolId: 'sch',
    status: 'issued' as const, amountDue: 10, academicYear, studentName: 'S', dueDate: '2026-05-01',
  });

  it('counts the bills under a name the year had before', () => {
    const [student] = groupYearDues([row('Old name'), row('New name'), row('Another')], 'sch', { academicYear: 'New name' }, ['Old name']);

    expect(student).toMatchObject({ yearDue: 20, otherYearsDue: 10 });
  });
});

describe('year dues wiring', () => {
  const run = async (items: unknown[]) => {
    const ddb = {
      getClient: jest.fn(async () => ({})),
      queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => {
        if (sk === 'FEE_STRUCTURE') return { items: [{ academicYear: 'Old name' }] };
        return { items: sk === 'INVOICE#issued#' ? items : [] };
      }),
    };
    const out = await yearDuesProposal(ddb as never, { tenantId: 't1', jwtToken: 'j' } as never, SCHOOL, { academicYear: 'Year now', academicYearId: YEAR_ID, limit: 10 });
    return { ddb, totals: out.totals };
  };

  it('counts a bill under a name the year had before, read from its fees', async () => {
    const { totals } = await run([inv(1, { academicYear: 'Old name' })]);

    expect(totals.yearDue).toBe(100);
  });

  it("reads each bill's year id, which decides over its label", async () => {
    const other = '44444444-4444-4444-8444-444444444444';
    const { ddb, totals } = await run([
      inv(1, { academicYear: 'Something else', academicYearId: YEAR_ID }),
      inv(2, { studentId: 'st2', academicYear: 'Year now', academicYearId: other, amountDue: 70 }),
    ]);

    expect(totals).toMatchObject({ students: 1, yearDue: 100 });
    const invoiceRead = ddb.queryGSI.mock.calls.find((c: unknown[]) => c[3] === 'INVOICE#issued#') as unknown[];
    expect(invoiceRead[12]).toContain('#academicYearId');
  });
});
