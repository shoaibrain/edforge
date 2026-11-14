import { resolvePaymentTargets, targetSummary, type PaymentTargetLoaders } from './payment-targets';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';

const SUNITA = '11111111-1111-4111-8111-111111111111';
const BIKASH = '22222222-2222-4222-8222-222222222222';
const ASHA = '33333333-3333-4333-8333-333333333333';
const ANIL = '44444444-4444-4444-8444-444444444444';
const INV_B = 'b0000000-0000-4000-8000-00000000000b';
const INV_A = 'a0000000-0000-4000-8000-00000000000a';
const INV_N = 'c0000000-0000-4000-8000-00000000000c';

const invoice = (invoiceId: string, invoiceNumber: string, studentId: string, studentName: string) =>
  ({ invoiceId, invoiceNumber, studentId, studentName }) as InvoiceEntity;
const account = (studentId: string, studentName: string, openingBalanceAsOf?: string) =>
  ({ studentId, studentName, openingBalanceAsOf }) as BillingAccountEntity;

function loaders(invoices: InvoiceEntity[], accounts: BillingAccountEntity[]) {
  const l = {
    getInvoices: jest.fn(async (ids: string[]) => invoices.filter(i => ids.includes(i.invoiceId))),
    getAccounts: jest.fn(async (ids: string[]) => accounts.filter(a => ids.includes(a.studentId))),
  } satisfies PaymentTargetLoaders;
  return l;
}

const INVOICES = [
  invoice(INV_B, 'INV-0101', BIKASH, 'Bikash Thapa'),
  invoice(INV_A, 'INV-0102', ASHA, 'Asha Gurung'),
  invoice(INV_N, 'INV-0103', ANIL, 'Anil Gurung'),
];
const ACCOUNTS = [
  account(SUNITA, 'Sunita Rai', '2026-04-14'),
  account(BIKASH, 'Bikash Thapa', '2026-04-14'),
  account(ASHA, 'Asha Gurung'),
  account(ANIL, 'Anil Gurung', '2026-04-14'),
];

const shapes = {
  plain: { invoiceId: INV_B, studentId: BIKASH, amount: 1000, applications: [{ targetType: 'invoice' as const, invoiceId: INV_B, amount: 1000 }] },
  prePd: { invoiceId: INV_B, studentId: BIKASH, amount: 900 },
  openingOnly: { invoiceId: null, studentId: SUNITA, amount: 1200, applications: [{ targetType: 'opening_balance' as const, studentId: SUNITA, amount: 1200 }] },
  mixed: {
    invoiceId: INV_B, studentId: BIKASH, amount: 3000,
    applications: [
      { targetType: 'invoice' as const, invoiceId: INV_B, amount: 2000 },
      { targetType: 'opening_balance' as const, amount: 1000 },
    ],
  },
  family: {
    invoiceId: null, studentId: null, amount: 3000,
    applications: [
      { targetType: 'invoice' as const, invoiceId: INV_A, amount: 1500 },
      { targetType: 'invoice' as const, invoiceId: INV_N, amount: 1500 },
    ],
  },
  siblingsOpening: {
    invoiceId: null, studentId: null, amount: 1500,
    applications: [
      { targetType: 'opening_balance' as const, studentId: ASHA, amount: 700 },
      { targetType: 'opening_balance' as const, studentId: ANIL, amount: 800 },
    ],
  },
};

describe('resolvePaymentTargets', () => {
  it('resolves every payment shape on a page with one invoice read and one account read', async () => {
    const l = loaders(INVOICES, ACCOUNTS);
    const page = Object.values(shapes);
    const { targets } = await resolvePaymentTargets(page, l);

    expect(l.getInvoices).toHaveBeenCalledTimes(1);
    expect(l.getAccounts).toHaveBeenCalledTimes(1);
    expect(new Set(l.getInvoices.mock.calls[0][0])).toEqual(new Set([INV_B, INV_A, INV_N]));
    expect(new Set(l.getAccounts.mock.calls[0][0])).toEqual(new Set([SUNITA, BIKASH, ASHA, ANIL]));

    const [plain, prePd, openingOnly, mixed, family, siblingsOpening] = targets;
    expect(plain).toEqual([
      { kind: 'invoice', invoiceId: INV_B, invoiceNumber: 'INV-0101', studentId: BIKASH, studentName: 'Bikash Thapa', amount: 1000 },
    ]);
    expect(prePd).toEqual([
      { kind: 'invoice', invoiceId: INV_B, invoiceNumber: 'INV-0101', studentId: BIKASH, studentName: 'Bikash Thapa', amount: 900 },
    ]);
    expect(openingOnly).toEqual([
      { kind: 'previous_balance', studentId: SUNITA, studentName: 'Sunita Rai', asOf: '2026-04-14', amount: 1200 },
    ]);
    expect(mixed).toEqual([
      { kind: 'invoice', invoiceId: INV_B, invoiceNumber: 'INV-0101', studentId: BIKASH, studentName: 'Bikash Thapa', amount: 2000 },
      { kind: 'previous_balance', studentId: BIKASH, studentName: 'Bikash Thapa', asOf: '2026-04-14', amount: 1000 },
    ]);
    expect(family!.map(t => [t.kind, t.studentName, t.amount])).toEqual([
      ['invoice', 'Asha Gurung', 1500],
      ['invoice', 'Anil Gurung', 1500],
    ]);
    expect(siblingsOpening).toEqual([
      { kind: 'previous_balance', studentId: ASHA, studentName: 'Asha Gurung', amount: 700 },
      { kind: 'previous_balance', studentId: ANIL, studentName: 'Anil Gurung', asOf: '2026-04-14', amount: 800 },
    ]);
  });

  it('gives an opening leg with no student of its own the sole invoice\'s student', async () => {
    const legacy = { ...shapes.mixed, studentId: null };
    const { targets } = await resolvePaymentTargets([legacy], loaders(INVOICES, ACCOUNTS));
    expect(targets[0]![1]).toMatchObject({ kind: 'previous_balance', studentId: BIKASH, studentName: 'Bikash Thapa' });
  });

  it('names a previous balance whose account is gone with an empty name', async () => {
    const { targets } = await resolvePaymentTargets([shapes.openingOnly], loaders(INVOICES, []));
    expect(targets[0]).toEqual([{ kind: 'previous_balance', studentId: SUNITA, studentName: '', amount: 1200 }]);
  });

  it('leaves a payment whose invoice is missing unresolved, and the rest of the page resolved', async () => {
    const { targets } = await resolvePaymentTargets([shapes.family, shapes.plain], loaders([INVOICES[0]], ACCOUNTS));
    expect(targets[0]).toBeUndefined();
    expect(targets[1]).toHaveLength(1);
  });

  it('makes no reads for an empty page', async () => {
    const l = loaders(INVOICES, ACCOUNTS);
    expect((await resolvePaymentTargets([], l)).targets).toEqual([]);
    expect(l.getInvoices).not.toHaveBeenCalled();
    expect(l.getAccounts).not.toHaveBeenCalled();
  });
});

describe('targetSummary', () => {
  it('names one student and one invoice for a single-student payment', async () => {
    const { targets } = await resolvePaymentTargets([shapes.mixed], loaders(INVOICES, ACCOUNTS));
    expect(targetSummary(targets[0]!)).toEqual({ studentId: BIKASH, studentName: 'Bikash Thapa', invoiceNumber: 'INV-0101' });
  });

  it('joins the names and has no single invoice number for a family payment', async () => {
    const { targets } = await resolvePaymentTargets([shapes.family, shapes.siblingsOpening, shapes.openingOnly], loaders(INVOICES, ACCOUNTS));
    expect(targetSummary(targets[0]!)).toEqual({ studentName: 'Asha Gurung, Anil Gurung', invoiceNumber: null });
    expect(targetSummary(targets[1]!)).toEqual({ studentName: 'Asha Gurung, Anil Gurung', invoiceNumber: null });
    expect(targetSummary(targets[2]!)).toEqual({ studentId: SUNITA, studentName: 'Sunita Rai', invoiceNumber: null });
  });
});
