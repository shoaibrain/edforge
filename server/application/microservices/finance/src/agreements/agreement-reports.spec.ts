import { computeStandard, matchesAgreementStanding, schoolMonthsTouched, sortAgreementRows, summarizeAgreementRows, type SummaryRow } from './agreement-reports';
import { parseAgreementListView } from './agreements.controller';

const fee = (id: string, o: Record<string, unknown> = {}) => ({
  feeStructureId: id, name: id, feeType: 'tuition', amount: 1000, taxRate: 0, taxType: 'none', frequency: 'monthly', gradeLevels: [],
  isActive: true, effectiveFrom: '2026-04-14', academicYear: '2083', ...o,
}) as any;

describe('schoolMonthsTouched', () => {
  it('counts BS months and gregorian months a range touches', () => {
    expect(schoolMonthsTouched('2026-11-17', '2027-01-12', 'bikram_sambat')).toBe(2);
    expect(schoolMonthsTouched('2026-11-17', '2027-01-20', 'bikram_sambat')).toBe(3);
    expect(schoolMonthsTouched('2026-11-10', '2027-01-05', 'gregorian')).toBe(3);
  });
});

describe('computeStandard (#1488)', () => {
  const base = {
    studentIds: ['a', 'b'], coveredFeeTypes: ['tuition', 'examination'], effectiveFrom: '2026-11-17', effectiveTo: '2027-02-12',
    families: new Map(), students: new Map([['a', { gradeLevel: '3' }], ['b', { gradeLevel: '9' }]]), calendarSystem: 'bikram_sambat' as const,
  };

  it('prices monthly and quarterly fees by the cycles inside the term, per child', () => {
    const fees = [fee('t3', { gradeLevels: ['3'] }), fee('t9', { gradeLevels: ['9'], amount: 2000 }), fee('ex', { feeType: 'examination', frequency: 'quarterly', amount: 600 })];
    const out = computeStandard({
      ...base, fees,
      terms: { agreementType: 'per_student', lines: [{ studentId: 'a', feeType: 'tuition', amount: 2000 }, { studentId: 'b', feeType: 'tuition', amount: 4000 }] } as any,
    });
    expect(out.students[0]).toMatchObject({ studentId: 'a', total: 3600 });
    expect(out.students[0].lines).toEqual([
      { feeType: 'tuition', feeStructureId: 't3', rate: 1000, frequency: 'monthly', cycles: 3, amount: 3000 },
      { feeType: 'examination', feeStructureId: 'ex', rate: 600, frequency: 'quarterly', cycles: 1, amount: 600 },
    ]);
    expect(out.students[1].total).toBe(6600);
    expect(out).toMatchObject({ total: 10200, agreed: 6000, off: 4200, offPercent: 41 });
  });

  it('a fixed-total agreement agrees the allocation total', () => {
    const out = computeStandard({
      ...base, fees: [fee('t', {})],
      terms: { agreementType: 'fixed_total', totalAmount: 5000, allocation: [{ studentId: 'a', amount: 2500 }, { studentId: 'b', amount: 2500 }] } as any,
    });
    expect(out).toMatchObject({ total: 6000, agreed: 5000, off: 1000, offPercent: 17 });
  });

  it('leaves out taxed fees, opt-in fees, fees outside the term, and an annual fee already billed; a child with no fee totals 0', () => {
    const fees = [
      fee('taxed', { taxRate: 13 }), fee('optin', { assignmentMode: 'opt_in' }), fee('later', { effectiveFrom: '2027-06-01' }),
      fee('annual', { feeType: 'examination', frequency: 'annual', amount: 500 }), fee('g9', { gradeLevels: ['9'] }),
    ];
    const out = computeStandard({ ...base, fees, billedFeeIds: new Map([['a', new Set(['annual'])]]) });
    expect(out.students[0]).toMatchObject({ studentId: 'a', total: 0, lines: [] });
    expect(out.students[1].lines.map((l) => l.feeStructureId)).toEqual(['annual', 'g9']);
  });

  it('a termly fee is priced once for each school term the agreement touches (#1515)', () => {
    const schoolTerms = [
      { startDate: '2026-08-16', endDate: '2026-12-15' }, { startDate: '2026-12-16', endDate: '2027-04-13' }, { startDate: '2027-04-14', endDate: '2027-08-15' },
    ];
    const fees = [fee('ex', { feeType: 'examination', frequency: 'term', amount: 600 })];
    const out = computeStandard({ ...base, studentIds: ['a'], fees, schoolTerms });
    expect(out.students[0].lines).toEqual([{ feeType: 'examination', feeStructureId: 'ex', rate: 600, frequency: 'term', cycles: 2, amount: 1200 }]);
    expect(() => computeStandard({ ...base, studentIds: ['a'], fees })).toThrow(/terms/);
  });

  it('a term crossing the year boundary uses each fee only while it runs', () => {
    const fees = [fee('old', { effectiveTo: '2026-12-15' }), fee('new', { effectiveFrom: '2026-12-16', amount: 1200 })];
    const out = computeStandard({ ...base, studentIds: ['a'], fees });
    expect(out.students[0].lines.map((l) => [l.feeStructureId, l.cycles])).toEqual([['old', 1], ['new', 2]]);
  });
});

describe('agreements summary and list view', () => {
  const today = '2026-11-21';
  const entity = (id: string, o: Record<string, unknown> = {}) => ({
    agreementId: id, title: id, studentIds: [`${id}-s`], effectiveFrom: '2026-10-01', effectiveTo: '2027-03-01', createdAt: `2026-0${id.length}-01`,
    terms: { agreementType: 'fixed_total', totalAmount: 100000, allocation: [{ studentId: `${id}-s`, amount: 100000 }] }, ...o,
  }) as any;
  const row = (id: string, o: Partial<SummaryRow> = {}): SummaryRow => ({
    entity: entity(id), status: 'active', billed: 40000, collected: 30000, outstanding: 10000, arrears: 0, lateInvoices: 0,
    byMonth: new Map([['2083-08', { billed: 40000, collected: 30000 }]]), studentsLeft: 0, ...o,
  });
  const rows = [
    row('a'), row('bb', { arrears: 6000, lateInvoices: 2, standardOff: 20000, entity: entity('bb', { familyId: 'f1', studentIds: ['x', 'y'] }) }),
    row('ccc', { billed: 0, collected: 0, outstanding: 0, byMonth: new Map(), studentsLeft: 1, entity: entity('ccc', { effectiveTo: '2026-12-10' }) }),
    row('d', { status: 'draft' }), row('e', { status: 'cancelled', billed: 99999 }), row('f', { status: 'superseded' }),
  ];

  it('sums only what is in force and counts what to act on', () => {
    const s = summarizeAgreementRows(rows, today);
    expect(s.inForce).toEqual({ agreements: 3, students: 4, families: 1 });
    expect(s.money).toEqual({ agreed: 300000, billed: 80000, collected: 60000, outstanding: 20000, notYetBilled: 220000 });
    expect(s.counts).toEqual({ draft: 1, behind: 1, notBilledYet: 1, endingIn30Days: 1, studentLeftSchool: 1, ended: 2 });
    expect(s.byMonth).toEqual([{ month: '2083-08', billed: 80000, collected: 60000 }]);
    expect(s.arrears).toEqual({ total: 6000, agreements: [{ agreementId: 'bb', title: 'bb', amount: 6000 }] });
    expect(s.belowStandard.total).toBe(20000);
  });

  it('filters by standing and sorts stably', () => {
    const facts = rows.map((r) => ({ entity: r.entity, status: r.status, outstanding: r.outstanding, lateInvoices: r.lateInvoices, billed: r.billed, off: r.standardOff ?? 0, grades: new Set<string>() }));
    const ids = (l: typeof facts) => l.map((f) => f.entity.agreementId);
    expect(ids(facts.filter((f) => matchesAgreementStanding(f, 'behind', today, 30)))).toEqual(['bb']);
    expect(ids(facts.filter((f) => matchesAgreementStanding(f, 'notBilledYet', today, 30)))).toEqual(['ccc']);
    expect(ids(facts.filter((f) => matchesAgreementStanding(f, 'ending', today, 30)))).toEqual(['ccc']);
    expect(ids(sortAgreementRows(facts, 'concession'))[0]).toBe('bb');
    expect(ids(sortAgreementRows(facts, 'endDate'))[0]).toBe('ccc');
    expect(ids(sortAgreementRows(facts, 'owed')).slice(0, 3)).toEqual(['a', 'bb', 'd']);
  });

  it('parses the list view query', () => {
    expect(parseAgreementListView({})).toBeUndefined();
    expect(parseAgreementListView({ standing: 'behind', sort: 'owed', endsBefore: '2027-01-01' })).toMatchObject({ standing: 'behind', sort: 'owed' });
    expect(() => parseAgreementListView({ standing: 'late' })).toThrow();
    expect(() => parseAgreementListView({ endsBefore: '1/1/27' })).toThrow();
  });
});
