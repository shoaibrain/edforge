import { InvoicesService } from './invoices.service';
import { estimatedFeeAmount, findUnbilledChildren } from './unbilled-report';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
const fee = (id: string, o: Record<string, unknown> = {}) => ({
  feeStructureId: id, name: 'Tuition', frequency: 'monthly', amount: 1000, taxRate: 0, gradeLevels: ['3'], isActive: true,
  effectiveFrom: '2026-04-14', academicYear: '2083', ...o,
});
const invoice = (studentId: string, ids: string[], o: Record<string, unknown> = {}) => ({
  studentId, status: 'issued', billingPeriod: '2083-08', issuedDate: '2026-11-20', lineItems: ids.map((feeStructureId) => ({ feeStructureId })), ...o,
});

describe('findUnbilledChildren', () => {
  const families = new Map([['t1', new Set(['t1', 't2'])], ['t2', new Set(['t1', 't2'])]]);
  const students = [
    { studentId: 'a', studentName: 'Asha', gradeLevel: '3', fees: [fee('t1')] as any },
    { studentId: 'b', studentName: 'Binod', gradeLevel: '3', fees: [fee('t1', { amount: 500, taxRate: 13 })] as any },
  ];

  it('lists a child with no invoice for the period, counting a copy of the fee as billed', () => {
    const out = findUnbilledChildren(students, [invoice('a', ['t2']) as any], families, (i) => i.billingPeriod === '2083-08');
    expect(out).toEqual([{ studentId: 'b', studentName: 'Binod', gradeLevel: '3', fees: [{ feeStructureId: 't1', name: 'Tuition', estimatedAmount: 565 }], estimatedAmount: 565 }]);
  });

  it('ignores cancelled invoices and other periods', () => {
    const out = findUnbilledChildren(students, [invoice('a', ['t1'], { status: 'cancelled' }) as any, invoice('b', ['t1'], { billingPeriod: '2083-07' }) as any], families, (i) => i.billingPeriod === '2083-08');
    expect(out.map((c) => c.studentId)).toEqual(['a', 'b']);
  });

  it('adds tax to the estimate', () => {
    expect(estimatedFeeAmount({ amount: 500, taxRate: 13 })).toBe(565);
  });
});

describe('InvoicesService.unbilled (#1503)', () => {
  function build(directory: Map<string, any>, invoices: any[]) {
    const identity: any = {
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'y1', name: '2083', startDate: '2026-04-14', endDate: '2027-04-13' }]),
      getStudentDirectoryBySchool: jest.fn().mockResolvedValue(directory),
    };
    const settings: any = { getCalendarSystem: jest.fn().mockResolvedValue('bikram_sambat') };
    const fees: any = {
      listActiveForYear: jest.fn().mockResolvedValue([fee('t1'), fee('exam', { frequency: 'annual' }), fee('later', { effectiveFrom: '2027-01-01' })]),
      getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
    };
    const service = new InvoicesService({} as any, {} as any, identity, settings, {} as any, fees, {} as any, {} as any);
    (service as any).schoolToday = jest.fn().mockResolvedValue('2026-12-01');
    (service as any).readStaffList = jest.fn().mockResolvedValue({ items: invoices, truncated: false });
    (service as any).seedFeeAssignmentMemo = jest.fn().mockResolvedValue(new Map());
    (service as any).seedEnrollmentTypeMemo = jest.fn().mockResolvedValue(undefined);
    return service;
  }

  it('lists active children in an applicable grade with no invoice for the BS month', async () => {
    const directory = new Map<string, any>([
      ['a', { fullName: 'Asha', gradeLevel: '3', status: 'active' }],
      ['b', { fullName: 'Binod', gradeLevel: '3', status: 'active' }],
      ['c', { fullName: 'Chandra', gradeLevel: '5', status: 'active' }],
      ['d', { fullName: 'Dipa', gradeLevel: '3', status: 'withdrawn' }],
    ]);
    const out = await build(directory, [invoice('a', ['t1'])]).unbilled('sch', ctx, { period: '2083-08' });
    expect(out.academicYear).toBe('2083');
    expect(out.items.map((c) => c.studentId)).toEqual(['b']);
    expect(out.estimatedTotal).toBe(1000);
  });

  it('matches an invoice with no label by its issue date in the BS month', async () => {
    const directory = new Map<string, any>([['a', { fullName: 'Asha', gradeLevel: '3', status: 'active' }]]);
    const out = await build(directory, [invoice('a', ['t1'], { billingPeriod: undefined, issuedDate: '2026-11-20' })]).unbilled('sch', ctx, { period: '2083-08' });
    expect(out.items).toEqual([]);
  });

  it('requires a period', async () => {
    await expect(build(new Map(), []).unbilled('sch', ctx, { period: ' ' })).rejects.toMatchObject({ response: { code: 'BILLING_PERIOD_REQUIRED' } });
  });
});
