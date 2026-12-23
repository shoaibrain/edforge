import {
  billedTwiceDecisionListResponseSchema,
  billedTwiceDecisionSchema,
  billedTwiceDecisionViewSchema,
} from './billed-twice.schema';

const keep = { studentId: 'stu-1', feeStructureId: 'fee-1', invoiceIds: ['inv-a', 'inv-b'], decision: 'keep_both', reason: 'Hostel term, not a repeat' };
const askVoid = { ...keep, decision: 'void_requested', reason: 'Charged twice for December', voidInvoiceId: 'inv-b' };

const view = {
  pairKey: 'a'.repeat(64),
  schoolId: 'school-1',
  studentId: 'stu-1',
  feeStructureId: 'fee-1',
  invoiceIds: ['inv-a', 'inv-b'],
  decision: 'keep_both',
  state: 'settled',
  reason: 'Hostel term, not a repeat',
  voidInvoiceId: null,
  voidRequestId: null,
  decidedBy: 'user-1',
  decidedByRole: 'Accountant',
  decidedAt: '2026-12-23T10:00:00.000Z',
  version: 1,
};

describe('billedTwiceDecisionSchema', () => {
  it('accepts both decisions and trims the reason', () => {
    expect(billedTwiceDecisionSchema.parse({ ...keep, reason: '  Hostel term  ' }).reason).toBe('Hostel term');
    expect(billedTwiceDecisionSchema.safeParse(askVoid).success).toBe(true);
  });

  it.each([
    ['one invoice', { ...keep, invoiceIds: ['inv-a'] }],
    ['the same invoice twice', { ...keep, invoiceIds: ['inv-a', 'inv-a'] }],
    ['more than ten invoices', { ...keep, invoiceIds: Array.from({ length: 11 }, (_, i) => `inv-${i}`) }],
    ['a blank reason', { ...keep, reason: '   ' }],
    ['a reason over 500 characters', { ...keep, reason: 'x'.repeat(501) }],
    ['a void with no invoice', { ...askVoid, voidInvoiceId: undefined }],
    ['a void of an invoice outside the pair', { ...askVoid, voidInvoiceId: 'inv-z' }],
    ['keep_both naming a void', { ...keep, voidInvoiceId: 'inv-a' }],
    ['an unknown field', { ...keep, voidRequestId: 'req-1' }],
  ])('refuses %s', (_label, body) => {
    expect(billedTwiceDecisionSchema.safeParse(body).success).toBe(false);
  });
});

describe('billedTwiceDecisionViewSchema / billedTwiceDecisionListResponseSchema', () => {
  it('accepts a settled and a waiting decision in a list', () => {
    const waiting = { ...view, decision: 'void_requested', state: 'waiting', voidInvoiceId: 'inv-b', version: 2 };
    const list = { items: [view, waiting], truncated: false };
    expect(billedTwiceDecisionListResponseSchema.parse(list)).toEqual(list);
  });

  it('rejects an unknown state or a missing voidRequestId', () => {
    const { voidRequestId: _r, ...noRequestId } = view;
    expect(billedTwiceDecisionViewSchema.safeParse({ ...view, state: 'done' }).success).toBe(false);
    expect(billedTwiceDecisionViewSchema.safeParse(noRequestId).success).toBe(false);
  });
});
