import { addLate, lateRows, type LateTally } from './by-section';
import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { DashboardService } from './dashboard.service';
import type { RequestContext } from '../common/entities/base.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import { toPaisa } from '../common/utils/money';

const flagOn = jest.fn<(key: string, tenantId: string) => Promise<boolean>>();
jest.mock('../common/flags/finance-flags', () => ({ financeFlagOn: (key: string, tenantId: string) => flagOn(key, tenantId) }));

const CTX: RequestContext = { userId: 'u', tenantId: 'tenant-a', email: 'e@example.com', role: 'TenantAdmin', jwtToken: 'jwt' };
const SCHOOL = 'school-a';
const YEARS = [
  { yearId: 'y1', name: '2025-26', startDate: '2025-04-01', endDate: '2026-03-31' },
  { yearId: 'y2', name: '2026-27', startDate: '2026-04-01', endDate: '2027-03-31' },
];

type Sections = Map<string, string> | null;

function service(invoices: Partial<InvoiceEntity>[], sections: Sections) {
  const ddb = {
    getClient: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
    queryGSI: jest.fn(async (...args: unknown[]) => ({ items: args[3] === 'INVOICE' ? invoices : [], hasMore: false })),
  };
  const identity = {
    getTenantTimezone: jest.fn<() => Promise<string>>().mockResolvedValue('UTC'),
    getAcademicYears: jest.fn<() => Promise<typeof YEARS>>().mockResolvedValue(YEARS),
    getStudentClassSections: jest.fn<(s: string, y: string) => Promise<Sections>>().mockResolvedValue(sections),
    getUserDisplayName: jest.fn<() => Promise<string | null>>().mockResolvedValue(null),
  };
  return { svc: new DashboardService(ddb as never, identity as never), identity };
}

const inv = (over: Partial<InvoiceEntity>): Partial<InvoiceEntity> => ({
  invoiceId: 'i', invoiceNumber: 'N', studentId: 's1', studentName: 'Student', academicYear: '2026-27',
  status: 'issued', grandTotal: 100, amountPaid: 0, amountDue: 100, issuedDate: '2026-05-01',
  dueDate: '2026-05-15', createdAt: '2026-05-01T00:00:00Z', gradeLevel: '3', lineItems: [], ...over,
});

beforeEach(() => {
  flagOn.mockReset();
  flagOn.mockResolvedValue(true);
});

describe('dashboard bySection (#2365)', () => {
  it('is absent with the flag off and never reads the sections', async () => {
    flagOn.mockResolvedValue(false);
    const { svc, identity } = service([inv({})], new Map([['s1', 'A']]));
    const res = await svc.getSummary(SCHOOL, CTX, { academicYearId: 'y2' });
    expect(res.bySection).toBeUndefined();
    expect(res.bySectionYear).toBeUndefined();
    expect(identity.getStudentClassSections).not.toHaveBeenCalled();
  });

  it('is absent when the sections cannot be read', async () => {
    const { svc } = service([inv({})], null);
    const res = await svc.getSummary(SCHOOL, CTX, { academicYearId: 'y2' });
    expect(res.bySection).toBeUndefined();
    expect(res.byGradeLevel).toHaveLength(1);
  });

  it('without a year asked, uses the year holding today and puts other years\u2019 bills under no section', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-23T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
    try {
      const { svc, identity } = service([
        inv({ invoiceId: '1', studentId: 's1', grandTotal: 25.5, amountDue: 25.5 }),
        inv({ invoiceId: '4', studentId: 's1', academicYear: '2025-26', grandTotal: 40, amountDue: 40 }),
      ], new Map([['s1', 'A']]));
      const res = await svc.getSummary(SCHOOL, CTX, {});
      expect(identity.getStudentClassSections).toHaveBeenCalledWith(SCHOOL, 'y2', CTX);
      expect(res.bySectionYear).toEqual({ academicYearId: 'y2', academicYear: '2026-27' });
      expect(res.bySection).toEqual([
        { gradeLevel: '3', section: 'A', invoiceCount: 1, totalInvoiced: 25.5, totalCollected: 0, outstanding: 25.5 },
        { gradeLevel: '3', section: null, invoiceCount: 1, totalInvoiced: 40, totalCollected: 0, outstanding: 40 },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('uses the year asked for and names it', async () => {
    const { svc, identity } = service([
      inv({ invoiceId: '1', studentId: 's1', grandTotal: 100.1, amountPaid: 50.05, amountDue: 50.05, status: 'partially_paid' }),
      inv({ invoiceId: '2', studentId: 's2', grandTotal: 200, amountPaid: 200, amountDue: 0, status: 'paid' }),
      inv({ invoiceId: '3', studentId: 's3', grandTotal: 30.2, amountDue: 30.2 }),
      inv({ invoiceId: '5', studentId: 's4', gradeLevel: '4', grandTotal: 10, amountDue: 10 }),
      inv({ invoiceId: '6', studentId: 's1', status: 'draft', grandTotal: 999, amountDue: 999 }),
      inv({ invoiceId: '7', studentId: 's1', status: 'cancelled', grandTotal: 999, amountDue: 999 }),
    ], new Map([['s1', 'A'], ['s2', 'B'], ['s4', 'A']]));
    const res = await svc.getSummary(SCHOOL, CTX, { academicYearId: 'y2' });
    expect(identity.getStudentClassSections).toHaveBeenCalledWith(SCHOOL, 'y2', CTX);
    expect(res.bySectionYear).toEqual({ academicYearId: 'y2', academicYear: '2026-27' });
    expect(res.bySection).toEqual([
      { gradeLevel: '3', section: 'A', invoiceCount: 1, totalInvoiced: 100.1, totalCollected: 50.05, outstanding: 50.05 },
      { gradeLevel: '3', section: 'B', invoiceCount: 1, totalInvoiced: 200, totalCollected: 200, outstanding: 0 },
      { gradeLevel: '3', section: null, invoiceCount: 1, totalInvoiced: 30.2, totalCollected: 0, outstanding: 30.2 },
      { gradeLevel: '4', section: 'A', invoiceCount: 1, totalInvoiced: 10, totalCollected: 0, outstanding: 10 },
    ]);
  });

  it('names who is past due in each section, leaving out bills not yet due, paid or still drafts', async () => {
    const past = '2020-01-01';
    const { svc } = service([
      inv({ invoiceId: 'late', studentId: 's1', studentName: 'Ada', amountDue: 40.5, dueDate: past }),
      inv({ invoiceId: 'not-due', studentId: 's2', studentName: 'Ben', dueDate: '2099-01-01' }),
      inv({ invoiceId: 'paid', studentId: 's3', studentName: 'Cy', status: 'paid', amountPaid: 100, amountDue: 0, dueDate: past }),
      inv({ invoiceId: 'draft', studentId: 's4', studentName: 'Di', status: 'draft', dueDate: past }),
    ], new Map([['s1', 'A'], ['s2', 'A'], ['s3', 'A'], ['s4', 'A']]));

    const res = await svc.getSummary(SCHOOL, CTX, { academicYearId: 'y2' });

    expect(res.lateBySection).toEqual([
      { gradeLevel: '3', section: 'A', students: [{ studentId: 's1', studentName: 'Ada', amountDue: 40.5 }] },
    ]);
  });

  // Flips the switch and changes the caller inside the 5-minute cache window.
  it('a switch flipped inside the cache window changes the shape at once', async () => {
    const { svc } = service([inv({})], new Map([['s1', 'A']]));
    flagOn.mockResolvedValue(false);
    expect((await svc.getSummary(SCHOOL, CTX, { academicYearId: 'y2' })).bySection).toBeUndefined();
    flagOn.mockResolvedValue(true);
    expect((await svc.getSummary(SCHOOL, CTX, { academicYearId: 'y2' })).bySection).toHaveLength(1);
    flagOn.mockResolvedValue(false);
    expect((await svc.getSummary(SCHOOL, CTX, { academicYearId: 'y2' })).bySection).toBeUndefined();
  });

  it('never serves one caller the breakdown read with another caller\u2019s scope', async () => {
    const { svc, identity } = service([inv({})], new Map([['s1', 'A']]));
    const narrow = { ...CTX, userId: 'narrow' };
    identity.getStudentClassSections.mockImplementation(async (...args: unknown[]) =>
      (args[2] as RequestContext).userId === 'narrow' ? null : new Map([['s1', 'A']]));
    expect((await svc.getSummary(SCHOOL, CTX, { academicYearId: 'y2' })).bySection).toHaveLength(1);
    expect((await svc.getSummary(SCHOOL, narrow, { academicYearId: 'y2' })).bySection).toBeUndefined();
    expect((await svc.getSummary(SCHOOL, CTX, { academicYearId: 'y2' })).bySection).toHaveLength(1);
    expect(identity.getStudentClassSections).toHaveBeenCalledTimes(2);
  });

  describe('with the switch off', () => {
    const FIXTURE = () => [
      inv({ invoiceId: '1', studentId: 's1', grandTotal: 100.1, amountPaid: 50.05, amountDue: 50.05, status: 'partially_paid' }),
      inv({ invoiceId: '2', studentId: 's2', grandTotal: 200.2, amountPaid: 200.2, amountDue: 0, status: 'paid' }),
      inv({ invoiceId: '3', studentId: 's3', grandTotal: 0.3, amountDue: 0.3 }),
      inv({ invoiceId: '4', studentId: 's4', gradeLevel: '4', grandTotal: 10.1, amountDue: 10.1 }),
    ];

    it('keeps the headline and grade figures', async () => {
      flagOn.mockResolvedValue(false);
      const res = await service(FIXTURE(), null).svc.getSummary(SCHOOL, CTX, { academicYearId: 'y2' });
      expect([res.totalInvoiced, res.collectedOnBills, res.outstanding]).toEqual([310.7, 250.25, 60.45]);
      expect(res.byGradeLevel).toEqual([
        { gradeLevel: '3', invoiceCount: 3, totalInvoiced: 300.6, totalCollected: 250.25, outstanding: 50.35 },
        { gradeLevel: '4', invoiceCount: 1, totalInvoiced: 10.1, totalCollected: 0, outstanding: 10.1 },
      ]);
    });

    it('counts a non-finite stored amount as 0 instead of failing', async () => {
      flagOn.mockResolvedValue(false);
      const bad = inv({ invoiceId: '5', studentId: 's5', grandTotal: Number.NaN, amountPaid: Number.POSITIVE_INFINITY, amountDue: Number.NaN });
      const res = await service([...FIXTURE(), bad], null).svc.getSummary(SCHOOL, CTX, { academicYearId: 'y2' });
      expect([res.totalInvoiced, res.collectedOnBills, res.outstanding]).toEqual([310.7, 250.25, 60.45]);
    });
  });

  it('adds up exactly to the grade rows and the headline, in every generated case', async () => {
    let seed = 2365;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
    const statuses = ['issued', 'partially_paid', 'paid', 'overdue', 'draft', 'cancelled', 'written_off'] as const;
    const grades = ['PG', 'NUR', '1', '2', '10', undefined] as const;
    const years = ['2026-27', '2026-27', '2025-26'] as const;
    const money = () => Math.floor(rand() * 5_000_000) / 100;

    for (let run = 0; run < 2000; run++) {
      const students = Array.from({ length: 1 + Math.floor(rand() * 8) }, (_, i) => `s${i}`);
      const sections = new Map<string, string>();
      for (const s of students) if (rand() < 0.75) sections.set(s, pick(['A', 'B', 'C', 'Ka']));
      const invoices = Array.from({ length: Math.floor(rand() * 25) }, (_, i) => {
        const status = pick(statuses);
        const grandTotal = money();
        const credited = rand() < 0.2 ? Math.min(grandTotal, money() / 10) : 0;
        const amountPaid = status === 'paid' ? Math.round((grandTotal - credited) * 100) / 100 : status === 'issued' ? 0 : Math.min(grandTotal, money());
        const amountDue = status === 'paid' ? 0 : Math.max(0, Math.round((grandTotal - credited - amountPaid) * 100) / 100);
        return inv({
          invoiceId: `i${i}`, studentId: pick(students), gradeLevel: pick(grades), academicYear: pick(years),
          status, grandTotal, amountPaid, amountDue, amountCredited: credited,
        });
      });
      const { svc } = service(invoices, sections);
      const res = await svc.getSummary(SCHOOL, CTX, { academicYear: '2026-27' });
      const rows = res.bySection!;
      expect(rows).toBeDefined();

      const sum = (xs: { totalInvoiced: number; totalCollected: number; outstanding: number; invoiceCount: number }[]) =>
        xs.reduce((t, r) => ({
          i: t.i + toPaisa(r.totalInvoiced), c: t.c + toPaisa(r.totalCollected), o: t.o + toPaisa(r.outstanding), n: t.n + r.invoiceCount,
        }), { i: 0, c: 0, o: 0, n: 0 });

      for (const g of res.byGradeLevel) {
        expect(sum(rows.filter((r) => r.gradeLevel === g.gradeLevel))).toEqual(sum([g]));
      }
      const all = sum(rows);
      expect(all).toEqual(sum(res.byGradeLevel));
      expect(all.i).toBe(toPaisa(res.totalInvoiced));
      expect(all.c).toBe(toPaisa(res.collectedOnBills));
      expect(all.o).toBe(toPaisa(res.outstanding));
      for (const r of rows) {
        for (const v of [r.totalInvoiced, r.totalCollected, r.outstanding]) expect(toPaisa(v) / 100).toBe(v);
        if (r.section !== null) expect([...sections.values()]).toContain(r.section);
      }
    }
  }, 120_000);
});

describe('late students per section', () => {
  it('sums each student once, most owed first', () => {
    const map: LateTally = new Map();
    addLate(map, '9', 'A', { studentId: 's1', studentName: 'Ada', paisa: 500 });
    addLate(map, '9', 'A', { studentId: 's2', studentName: 'Ben', paisa: 900 });
    addLate(map, '9', 'A', { studentId: 's1', studentName: 'Ada', paisa: 700 });

    expect(lateRows(map)).toEqual([{ gradeLevel: '9', section: 'A', students: [
      { studentId: 's1', studentName: 'Ada', amountDue: 12 },
      { studentId: 's2', studentName: 'Ben', amountDue: 9 },
    ] }]);
  });
});
