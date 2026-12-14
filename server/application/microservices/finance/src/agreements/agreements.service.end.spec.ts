import { AgreementsService } from './agreements.service';

const ctx = { tenantId: 't', userId: 'u', role: 'TenantAdmin', jwtToken: 'j' } as any;
const existing = (o: Record<string, unknown> = {}) => ({
  agreementId: 'a1', schoolId: 's', title: 'A', status: 'active', version: 2, isActive: true, studentIds: ['st'],
  effectiveFrom: '2026-10-01', effectiveTo: '2027-01-29', coveredFeeTypes: ['tuition'], statusHistory: [], gsi1sk: 'AGREEMENT#active#2026-10-01',
  terms: { agreementType: 'fixed_total', totalAmount: 12000, allocation: [{ studentId: 'st', amount: 12000 }] }, ...o,
}) as any;
const inv = (o: Record<string, unknown> = {}) => ({
  invoiceId: 'i1', invoiceNumber: 'N1', studentId: 'st', status: 'issued', isActive: true, agreementChainId: 'a1', grandTotal: 6000, amountPaid: 0,
  amountDue: 6000, dueDate: '2026-11-10', issuedDate: '2026-11-01', lineItems: [{ agreementId: 'a1', total: 6000 }], ...o,
}) as any;

function build(entity: any, invoices: any[], today = '2026-12-01') {
  const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue('UTC') };
  const service = new AgreementsService({ getClient: jest.fn().mockResolvedValue({}), getTableName: () => 'tbl' } as any, {} as any, identity, {} as any);
  const s = service as any;
  s.loadAgreement = jest.fn().mockResolvedValue(entity);
  s.loadChain = jest.fn().mockResolvedValue([]);
  s.queryStudentInvoicesExhaustive = jest.fn().mockResolvedValue(invoices);
  s.schoolToday = jest.fn().mockResolvedValue(today);
  s.cancel = jest.fn().mockResolvedValue({ id: 'a1', status: 'cancelled' });
  s.executeTransact = jest.fn().mockResolvedValue(undefined);
  s.buildPointerPut = jest.fn().mockReturnValue({ Put: {} });
  return { service, s };
}
const dto = (o: Record<string, unknown>) => ({ version: 2, mode: 'date', reason: 'Family left', ...o }) as any;
const code = async (p: Promise<unknown>) => { try { await p; } catch (e: any) { return e.response; } throw new Error('expected a refusal'); };

describe('AgreementsService.end (#1493)', () => {
  it('refuses with the open amount per invoice while an invoice the chain priced still owes', async () => {
    const { service, s } = build(existing(), [inv()]);
    const res = await code(service.end('s', 'a1', dto({ endsOn: '2026-12-01' }), ctx));
    expect(res.code).toBe('AGREEMENT_HAS_OPEN_BALANCE');
    expect(res.openInvoices).toEqual([{ invoiceId: 'i1', invoiceNumber: 'N1', studentId: 'st', dueDate: '2026-11-10', amountDue: 6000, agreementShare: 6000 }]);
    expect(s.cancel).not.toHaveBeenCalled();
  });

  it('ends now through cancel when nothing is open and nothing was paid ahead', async () => {
    const { service, s } = build(existing(), [inv({ status: 'paid', amountDue: 0, amountPaid: 6000 })]);
    const out = await service.end('s', 'a1', dto({ endsOn: '2026-12-01' }), ctx);
    expect(out).toMatchObject({ scheduled: false, endsOn: '2026-12-01' });
    expect(s.cancel).toHaveBeenCalledWith('s', 'a1', { version: 2, reason: expect.stringContaining('ended date on 2026-12-01') }, ctx);
  });

  it('works out the paid-ahead amount pro-rata by days of the term and asks for a choice', async () => {
    const paid = inv({ status: 'paid', amountDue: 0, amountPaid: 6000, grandTotal: 6000 });
    const { service, s } = build(existing({ effectiveFrom: '2026-10-01', effectiveTo: '2027-01-08', terms: { agreementType: 'fixed_total', totalAmount: 6000, allocation: [{ studentId: 'st', amount: 6000 }] } }), [paid], '2026-11-15');
    const res = await code(service.end('s', 'a1', dto({ endsOn: '2026-10-30' }), ctx));
    expect(res).toMatchObject({ code: 'PAID_AHEAD_DECISION_REQUIRED', paidAhead: { amount: 4200 } });
    s.paymentsForInvoice = jest.fn().mockResolvedValue([]);
    const out = await service.end('s', 'a1', dto({ endsOn: '2026-10-30', paidAhead: { action: 'refund' } }), ctx);
    expect(out.paidAhead).toEqual({ amount: 4200, action: 'refund' });
    expect(s.cancel.mock.calls[0][2].reason).toContain('paid ahead 4200: refund');
  });

  it('a scheduled end keeps the agreement active and shortens its term; only overdue invoices block it', async () => {
    const { service, s } = build(existing(), [inv({ dueDate: '2026-12-20' })]);
    const out = await service.end('s', 'a1', dto({ mode: 'termEnd' }), ctx);
    expect(out).toMatchObject({ scheduled: true, endsOn: '2027-01-29' });
    expect(s.cancel).not.toHaveBeenCalled();
    expect(s.executeTransact).toHaveBeenCalled();
    const scheduledDate = await service.end('s', 'a1', dto({ endsOn: '2026-12-31' }), ctx);
    expect(scheduledDate.agreement).toMatchObject({ effectiveTo: '2026-12-31', status: 'active' });

    const overdue = build(existing(), [inv({ dueDate: '2026-11-10' })]);
    expect((await code(overdue.service.end('s', 'a1', dto({ endsOn: '2026-12-31' }), ctx))).code).toBe('AGREEMENT_HAS_OPEN_BALANCE');
  });

  it('mistake is refused once the chain priced an invoice, and allowed before', async () => {
    const billed = build(existing(), [inv({ status: 'paid', amountDue: 0 })]);
    expect((await code(billed.service.end('s', 'a1', dto({ mode: 'mistake' }), ctx))).code).toBe('AGREEMENT_MISTAKE_AFTER_BILLING');
    const clean = build(existing(), []);
    expect((await clean.service.end('s', 'a1', dto({ mode: 'mistake' }), ctx)).scheduled).toBe(false);
    expect(clean.s.cancel).toHaveBeenCalled();
  });

  it('refuses an end date outside the term', async () => {
    const { service } = build(existing(), []);
    expect((await code(service.end('s', 'a1', dto({ endsOn: '2027-06-01' }), ctx))).code).toBe('INVALID_DATE_RANGE');
    expect((await code(service.end('s', 'a1', dto({}), ctx))).code).toBe('INVALID_DATE_RANGE');
  });

  it('plans the refund requests for money paid ahead, newest payment first, within what each payment holds', async () => {
    const paid = inv({ status: 'paid', amountDue: 0, amountPaid: 6000, grandTotal: 6000 });
    const { service, s } = build(existing({ effectiveFrom: '2026-10-01', effectiveTo: '2027-01-08', terms: { agreementType: 'fixed_total', totalAmount: 6000, allocation: [{ studentId: 'st', amount: 6000 }] } }), [paid], '2026-11-15');
    s.paymentsForInvoice = jest.fn().mockResolvedValue([
      { paymentId: 'p-old', invoiceId: 'i1', amount: 3000, status: 'completed', paidAt: '2026-10-05', refunds: [] },
      { paymentId: 'p-new', invoiceId: 'i1', amount: 3000, status: 'completed', paidAt: '2026-11-01', refunds: [{ status: 'completed', amount: 500 }] },
    ]);
    const out = await service.end('s', 'a1', dto({ endsOn: '2026-10-30', paidAhead: { action: 'refund' } }), ctx);
    expect(out.refundPlan).toEqual({
      lines: [
        { paymentId: 'p-new', invoiceId: 'i1', amount: 2500 },
        { paymentId: 'p-old', invoiceId: 'i1', amount: 1700 },
      ],
      shortfall: 0,
    });
  });

  it('reports a shortfall when the payments cannot cover the paid-ahead amount, and plans nothing for keep', async () => {
    const paid = inv({ status: 'paid', amountDue: 0, amountPaid: 6000, grandTotal: 6000 });
    const mk = () => build(existing({ effectiveFrom: '2026-10-01', effectiveTo: '2027-01-08', terms: { agreementType: 'fixed_total', totalAmount: 6000, allocation: [{ studentId: 'st', amount: 6000 }] } }), [paid], '2026-11-15');
    const short = mk();
    short.s.paymentsForInvoice = jest.fn().mockResolvedValue([{ paymentId: 'p1', invoiceId: 'i1', amount: 1000, status: 'completed', paidAt: '2026-10-05', refunds: [] }]);
    const out = await short.service.end('s', 'a1', dto({ endsOn: '2026-10-30', paidAhead: { action: 'refund' } }), ctx);
    expect(out.refundPlan).toEqual({ lines: [{ paymentId: 'p1', invoiceId: 'i1', amount: 1000 }], shortfall: 3200 });
    const keep = mk();
    keep.s.paymentsForInvoice = jest.fn();
    const kept = await keep.service.end('s', 'a1', dto({ endsOn: '2026-10-30', paidAhead: { action: 'keep' } }), ctx);
    expect(kept.refundPlan).toBeUndefined();
    expect(keep.s.paymentsForInvoice).not.toHaveBeenCalled();
  });

  it('ends the agreement without a plan when the payment lookup fails', async () => {
    const paid = inv({ status: 'paid', amountDue: 0, amountPaid: 6000, grandTotal: 6000 });
    const { service, s } = build(existing({ effectiveFrom: '2026-10-01', effectiveTo: '2027-01-08', terms: { agreementType: 'fixed_total', totalAmount: 6000, allocation: [{ studentId: 'st', amount: 6000 }] } }), [paid], '2026-11-15');
    s.paymentsForInvoice = jest.fn().mockRejectedValue(new Error('ddb throttled'));
    const out = await service.end('s', 'a1', dto({ endsOn: '2026-10-30', paidAhead: { action: 'refund' } }), ctx);
    expect(out.paidAhead).toEqual({ amount: 4200, action: 'refund' });
    expect(out.refundPlan).toBeUndefined();
    expect(s.cancel).toHaveBeenCalled();
  });
});
