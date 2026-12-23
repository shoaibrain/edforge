import { BadRequestException } from '@nestjs/common';
import { FinanceSearchController, receiptRow } from './finance-search.controller';

const SCHOOL = '11111111-1111-4111-8111-111111111111';
const tenant = { userId: 'u-1', tenantId: 't-1', email: 'x@example.test', globalRole: 'TenantAdmin' };
const req = { headers: { authorization: 'Bearer jwt' } };
const invoice = { id: 'inv-1', invoiceNumber: 'INV-2026-0042', studentId: 's-1', studentName: 'Maya Okafor', status: 'issued' };
const payment = { id: 'pay-1', receiptNumber: 'RCP-2026-0007', studentId: 's-1', studentName: 'Maya Okafor', status: 'completed', payerName: 'Ruth Okafor' };

function build() {
  const invoicesService = { list: jest.fn().mockResolvedValue({ items: [invoice], hasMore: false }) };
  const paymentsService = { listBySchool: jest.fn().mockResolvedValue({ items: [payment], hasMore: true }) };
  return { controller: new FinanceSearchController(invoicesService as never, paymentsService as never), invoicesService, paymentsService };
}

describe('FinanceSearchController (#2401)', () => {
  it('finds invoices by an INV number prefix on the invoice-number lookup', async () => {
    const { controller, invoicesService, paymentsService } = build();
    const res = await controller.search(SCHOOL, { q: 'inv-2026', limit: '3' }, tenant as never, req as never);
    expect(invoicesService.list).toHaveBeenCalledWith(SCHOOL, expect.anything(), { invoiceNumber: 'INV-2026', limit: 3 });
    expect(paymentsService.listBySchool).not.toHaveBeenCalled();
    expect(res).toEqual({
      schoolId: SCHOOL,
      q: 'inv-2026',
      groups: {
        invoices: { items: [{ id: 'inv-1', kind: 'invoice', schoolId: SCHOOL, title: 'INV-2026-0042', subtitle: 'Maya Okafor · issued', open: { invoiceId: 'inv-1', studentId: 's-1' } }], hasMore: false },
        receipts: { items: [], hasMore: false },
      },
    });
  });

  it('finds receipts by an RCP number prefix', async () => {
    const { controller, invoicesService, paymentsService } = build();
    const res = await controller.search(SCHOOL, { q: 'RCP-2026-0007' }, tenant as never, req as never);
    expect(paymentsService.listBySchool).toHaveBeenCalledWith(SCHOOL, expect.anything(), { search: 'RCP-2026-0007', limit: 5 });
    expect(invoicesService.list).not.toHaveBeenCalled();
    expect(res.groups.receipts).toEqual({
      items: [{ id: 'pay-1', kind: 'receipt', schoolId: SCHOOL, title: 'RCP-2026-0007', subtitle: 'Maya Okafor · completed', open: { paymentId: 'pay-1', studentId: 's-1' } }],
      hasMore: true,
    });
    expect(res.groups.invoices).toEqual({ items: [], hasMore: false });
  });

  it('reads nothing for text that is not a document number', async () => {
    const { controller, invoicesService, paymentsService } = build();
    const res = await controller.search(SCHOOL, { q: 'maya' }, tenant as never, req as never);
    expect(invoicesService.list).not.toHaveBeenCalled();
    expect(paymentsService.listBySchool).not.toHaveBeenCalled();
    expect(res.groups).toEqual({ invoices: { items: [], hasMore: false }, receipts: { items: [], hasMore: false } });
  });

  it('marks a failed group unavailable', async () => {
    const { controller, invoicesService } = build();
    invoicesService.list.mockRejectedValueOnce(new Error('boom'));
    const res = await controller.search(SCHOOL, { q: 'INV-1' }, tenant as never, req as never);
    expect(res.groups.invoices).toEqual({ items: [], hasMore: false, unavailable: true });
  });

  it.each([[{}], [{ q: 'R' }], [{ q: 'RCP', limit: 'x' }]])('refuses %j with 400 SEARCH_QUERY_INVALID', async (query) => {
    const { controller } = build();
    const err = await controller.search(SCHOOL, query, tenant as never, req as never).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'SEARCH_QUERY_INVALID' });
  });

  it('a receipt with no student names the payer', () => {
    expect(receiptRow({ ...payment, studentId: undefined, studentName: undefined } as never, SCHOOL)).toMatchObject({
      subtitle: 'Ruth Okafor · completed', open: { paymentId: 'pay-1' },
    });
  });
});
