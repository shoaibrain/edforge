/**
 * recordManualPaymentSchema — paying toward a previous (opening) balance.
 *
 * A payment could settle a previous balance only as the overflow of a
 * single-invoice payment. `applications[]` can now name a student's previous
 * balance directly, beside any number of invoices or on its own.
 */
import { recordManualPaymentSchema } from './payment.schema';

const INVOICE_1 = '11111111-aaaa-4aaa-8aaa-111111111111';
const INVOICE_2 = '22222222-bbbb-4bbb-8bbb-222222222222';
const STUDENT_A = '33333333-cccc-4ccc-8ccc-333333333333';
const STUDENT_B = '44444444-dddd-4ddd-8ddd-444444444444';
const KEY = '55555555-eeee-4eee-8eee-555555555555';

const opening = (studentId: string, amount: number) => ({ targetType: 'opening_balance' as const, studentId, amount });
const request = (applications: unknown[], over: Record<string, unknown> = {}) => ({
  gateway: 'cash',
  amount: (applications as Array<{ amount: number }>).reduce((s, a) => s + a.amount, 0),
  idempotencyKey: KEY,
  applications,
  ...over,
});
const issues = (input: unknown) => {
  const result = recordManualPaymentSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map(i => `${i.path.join('.')}: ${i.message}`);
};

describe('recordManualPaymentSchema — previous-balance entries', () => {
  it('accepts a previous balance on its own', () => {
    const parsed = recordManualPaymentSchema.parse(request([opening(STUDENT_A, 22550)]));
    expect(parsed.applications).toEqual([opening(STUDENT_A, 22550)]);
  });

  it('accepts invoices and a previous balance in one payment', () => {
    expect(
      issues(request([{ invoiceId: INVOICE_1, amount: 4100 }, { invoiceId: INVOICE_2, amount: 4100 }, opening(STUDENT_A, 22550)])),
    ).toEqual([]);
  });

  it('accepts one invoice with a previous balance', () => {
    expect(issues(request([{ invoiceId: INVOICE_1, amount: 4100 }, opening(STUDENT_A, 22550)]))).toEqual([]);
  });

  it('accepts one previous balance per sibling', () => {
    expect(issues(request([opening(STUDENT_A, 500), opening(STUDENT_B, 700)]))).toEqual([]);
  });

  it('rejects two previous-balance entries for the same student', () => {
    expect(issues(request([opening(STUDENT_A, 500), opening(STUDENT_A, 700)]))).toEqual([
      "applications: applications[] may carry at most one 'opening_balance' entry per student.",
    ]);
  });

  it('requires an idempotency key, because there may be no invoice to anchor a duplicate check', () => {
    expect(issues(request([opening(STUDENT_A, 500)], { idempotencyKey: undefined }))).toEqual([
      "idempotencyKey: idempotencyKey is required when applications[] includes an 'opening_balance' entry.",
    ]);
  });

  it('rejects an entry that names both an invoice and a previous balance', () => {
    const result = recordManualPaymentSchema.safeParse(
      request([{ targetType: 'opening_balance', studentId: STUDENT_A, invoiceId: INVOICE_1, amount: 500 }]),
    );
    expect(result.success).toBe(false);
  });

  it('rejects a previous-balance entry that does not say whose', () => {
    const result = recordManualPaymentSchema.safeParse(request([{ targetType: 'opening_balance', amount: 500 }]));
    expect(result.success).toBe(false);
  });

  it('rejects allocations that add up to more than the payment', () => {
    expect(issues(request([opening(STUDENT_A, 500)], { amount: 400 }))).toEqual([
      'applications: Sum of applications[].amount (500) cannot exceed the payment amount (400).',
    ]);
  });
});

describe('recordManualPaymentSchema — shapes that existed before are unchanged', () => {
  it('still accepts two invoices without an idempotency key', () => {
    expect(
      issues(request([{ invoiceId: INVOICE_1, amount: 100 }, { invoiceId: INVOICE_2, amount: 200 }], { idempotencyKey: undefined })),
    ).toEqual([]);
  });

  it('still refuses a single invoice through applications[]', () => {
    expect(issues(request([{ invoiceId: INVOICE_1, amount: 100 }]))).toEqual([
      "applications: applications[] needs at least two invoices, or an 'opening_balance' entry; use 'invoiceId' to pay a single invoice.",
    ]);
  });

  it('still refuses an empty applications[]', () => {
    expect(recordManualPaymentSchema.safeParse(request([], { amount: 100 })).success).toBe(false);
  });

  it('still accepts the single-invoice shape', () => {
    expect(issues({ invoiceId: INVOICE_1, gateway: 'cash', amount: 100 })).toEqual([]);
  });
});
