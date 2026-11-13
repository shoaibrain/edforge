/**
 * FIN-5.4 — every computation of `amountDue` respects `amountCredited`.
 *
 * F-01: the payment path recomputed `amountDue = grandTotal − amountPaid`, so
 * the next payment on a credited invoice erased the credit and billed the
 * family again. Rows written before the field existed read it as 0 and
 * behave exactly as before.
 */

import { InvoicesService } from './invoices.service';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import { invoiceEntityToDto } from '../common/mappers/invoice.mapper';

const ctx = { tenantId: 'tenant-1', userId: 'op-1', jwtToken: 'jwt', role: 'Accountant' } as any;

function invoice(overrides: Partial<InvoiceEntity> = {}): InvoiceEntity {
  return {
    tenantId: 'tenant-1',
    entityKey: 'INVOICE#school-1#inv-1',
    entityType: 'INVOICE',
    invoiceId: 'inv-1',
    invoiceNumber: 'INV-1',
    studentAccountId: 'acct-1',
    studentId: 'stu-1',
    studentName: 'S',
    schoolId: 'school-1',
    schoolName: 'School',
    academicYear: '2083',
    lineItems: [],
    subtotal: 4000,
    taxTotal: 0,
    discountTotal: 0,
    grandTotal: 4000,
    amountPaid: 0,
    amountDue: 4000,
    currency: 'NPR',
    dueDate: '2026-12-15',
    issuedDate: '2026-11-01',
    status: 'issued',
    version: 3,
    createdAt: '2026-11-01T00:00:00Z',
    createdBy: 'op-1',
    updatedAt: '2026-11-01T00:00:00Z',
    updatedBy: 'op-1',
    ...overrides,
  } as InvoiceEntity;
}

function service(): InvoicesService {
  const dynamoDBClient = { getTableName: () => 't' };
  return new InvoicesService(
    dynamoDBClient as any,
    {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  );
}

describe('payment on a credited invoice (buildApplyPaymentTransactItem)', () => {
  it('keeps the credit: 4,000 credited 1,000, paid 1,000, pay 2,000 → paid, due 0', () => {
    const out = service().buildApplyPaymentTransactItem(
      invoice({ amountCredited: 1000, amountPaid: 1000, amountDue: 2000, status: 'partially_paid' }),
      2000,
      ctx,
    );
    expect(out).toMatchObject({ newAmountPaid: 3000, newAmountDue: 0, newStatus: 'paid' });
  });

  it('a row without amountCredited behaves as before', () => {
    const out = service().buildApplyPaymentTransactItem(invoice(), 1500, ctx);
    expect(out).toMatchObject({ newAmountPaid: 1500, newAmountDue: 2500, newStatus: 'partially_paid' });
  });
});

describe('reversal on a credited invoice (buildReversePaymentTransactItem)', () => {
  it('voiding a payment re-opens only what was paid, never the credit', () => {
    const out = service().buildReversePaymentTransactItem(
      invoice({ amountCredited: 1000, amountPaid: 3000, amountDue: 0, status: 'paid' }),
      1000,
      ctx,
    );
    expect(out).toMatchObject({ newAmountPaid: 2000, newAmountDue: 1000, newStatus: 'partially_paid' });
  });

  it('a fully credited invoice with every payment reversed owes nothing and stays paid', () => {
    const out = service().buildReversePaymentTransactItem(
      invoice({ amountCredited: 4000, amountPaid: 500, amountDue: 0, status: 'paid' }),
      500,
      ctx,
    );
    expect(out).toMatchObject({ newAmountPaid: 0, newAmountDue: 0, newStatus: 'paid' });
  });

  it('a row without amountCredited behaves as before', () => {
    const out = service().buildReversePaymentTransactItem(
      invoice({ amountPaid: 4000, amountDue: 0, status: 'paid' }),
      4000,
      ctx,
    );
    expect(out).toMatchObject({ newAmountPaid: 0, newAmountDue: 4000, newStatus: 'issued' });
  });
});

describe('response', () => {
  it('amountCredited is 0 on a row written before the field existed', () => {
    expect(invoiceEntityToDto(invoice()).amountCredited).toBe(0);
    expect(invoiceEntityToDto(invoice({ amountCredited: 250 })).amountCredited).toBe(250);
  });
});
