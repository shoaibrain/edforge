/**
 * `StatementsService.getStatement` — the arithmetic of a statement of account.
 *
 * The sprint's origin question was "generate an invoice adding arrears and the
 * bill for Kartik". The answer is that arrears never go onto an invoice —
 * EdForge bills open-item, so a second document charging the same rupees would
 * double-bill the ledger. The statement is the document that restates them.
 *
 * These cases pin that the restatement reconciles:
 *
 *     previousBalance + periodCharges − periodPayments === closingBalance
 *
 * and that every figure is summed FORWARD from the ledger — never derived
 * backwards from `account.balance`, and never read off an individual entry's
 * stored running balance. `sumBefore`'s doc comment has the why.
 */

import { UnprocessableEntityException } from '@nestjs/common';
import { statementDescriptor } from '@aibrains/pdf-renderer';
import { reactPdf } from '@app/common-utils/lazy-pdf';
import { STATEMENT_PDF_MAX_LINES, StatementsService } from './statements.service';
import type { LedgerEntryEntity } from '../common/entities/ledger-entry.entity';

const ctx = {
  tenantId: 'tenant-x',
  userId: 'user-1',
  role: 'TenantAdmin',
  jwtToken: 'jwt-x',
} as any;

const SCHOOL_ID = 'school-a';
const ACCOUNT_ID = 'acc-1';
const STUDENT_ID = 'stu-1';

function entry(overrides: Partial<LedgerEntryEntity> = {}): LedgerEntryEntity {
  return {
    tenantId: 'tenant-x',
    entityKey: 'LEDGER#acc-1#e',
    entityType: 'LEDGER_ENTRY',
    entryId: 'e',
    studentAccountId: ACCOUNT_ID,
    studentId: STUDENT_ID,
    entryType: 'invoice',
    referenceId: 'ref',
    description: 'charge',
    debit: 0,
    credit: 0,
    balance: 0,
    date: '2026-11-10',
    gsi2pk: 'x',
    gsi2sk: 'x',
    createdAt: '2026-11-10T00:00:00Z',
    createdBy: 'u',
    updatedAt: '2026-11-10T00:00:00Z',
    updatedBy: 'u',
    version: 1,
    ...overrides,
  } as LedgerEntryEntity;
}

function page(items: LedgerEntryEntity[], lastEvaluatedKey?: string) {
  return { items, lastEvaluatedKey, hasMore: !!lastEvaluatedKey };
}

/**
 * `getStatement` makes exactly two ledger queries, in order: the period, then
 * everything before it. Nothing after the period is ever read.
 */
function mockLedger(
  ddb: { queryGSI: jest.Mock },
  period: LedgerEntryEntity[],
  before: LedgerEntryEntity[] = [],
) {
  ddb.queryGSI
    .mockResolvedValueOnce(page(period))
    .mockResolvedValueOnce(page(before));
}

describe('StatementsService.getStatement', () => {
  let service: StatementsService;
  let ddb: any;
  let accounts: any;
  let identity: any;

  const account = (overrides: Record<string, unknown> = {}) => ({
    id: ACCOUNT_ID,
    studentId: STUDENT_ID,
    schoolId: SCHOOL_ID,
    studentName: 'ABISHEK THAKUR',
    balance: 26650,
    totalPaid: 0,
    lastPaymentDate: null,
    createdAt: '2026-11-03T00:00:00Z',
    updatedAt: '2026-11-10T00:00:00Z',
    ...overrides,
  });

  beforeEach(() => {
    ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn().mockResolvedValue(page([])),
      batchGetItems: jest.fn().mockResolvedValue([]),
    };
    accounts = { getByAccountId: jest.fn().mockResolvedValue(account()) };
    identity = {
      getStudentDirectoryBySchool: jest
        .fn()
        .mockResolvedValue(
          new Map([[STUDENT_ID, { fullName: 'ABISHEK KUMAR THAKUR', gradeLevel: '9' }]]),
        ),
      getTenantCurrency: jest.fn().mockResolvedValue('NPR'),
      getTenantTimezone: jest.fn().mockResolvedValue(null),
    };
    service = new StatementsService(
      ddb,
      accounts,
      identity,
      // PdfLogoOptimizerService — only the PDF path uses it.
      { optimize: jest.fn() } as any,
    );
  });

  it('says the day a back-dated payment was received, on its payment and discount lines only', async () => {
    mockLedger(ddb, [
      entry({ entryId: 'p', entryType: 'payment', referenceId: 'late', date: '2026-11-10', credit: 100 }),
      entry({ entryId: 'd', entryType: 'discount', referenceId: 'late', date: '2026-11-10', debit: -10 }),
      entry({ entryId: 's', entryType: 'payment', referenceId: 'same-day', date: '2026-11-10', credit: 50 }),
      entry({ entryId: 'v', entryType: 'adjustment', referenceId: 'late', date: '2026-11-10', credit: -100 }),
    ]);
    ddb.batchGetItems.mockResolvedValue([
      { paymentId: 'late', paidAt: '2026-11-04' },
      { paymentId: 'same-day', paidAt: '2026-11-10T09:00:00Z' },
    ]);

    const statement = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, { from: '2026-11-01', to: '2026-11-30' });

    expect(Object.fromEntries(statement.lines.map((line) => [line.entryId, line.receivedDate]))).toEqual({
      p: '2026-11-04', d: '2026-11-04', s: undefined, v: undefined,
    });
  });

  it("restates the pilot's arrears instead of re-charging them", async () => {
    // Arrears of 22,550 were carried in as an opening balance before the
    // period; Kartik's tuition of 4,100 is the only charge inside it.
    mockLedger(
      ddb,
      [
        entry({
          entryId: 'k1',
          date: '2026-11-10',
          debit: 4100,
          description: 'Kartik tuition',
          entryType: 'invoice',
        }),
      ],
      // Carried in from paper before the period: the arrears themselves.
      [entry({ entryId: 'ob', date: '2026-11-03', debit: 22550, entryType: 'opening_balance' })],
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-01',
      to: '2026-11-30',
    });

    expect(res.previousBalance).toBe(22550);
    expect(res.periodCharges).toBe(4100);
    expect(res.periodPayments).toBe(0);
    expect(res.closingBalance).toBe(26650);

    // The restatement reconciles, which is the whole contract.
    expect(res.previousBalance + res.periodCharges - res.periodPayments).toBe(
      res.closingBalance,
    );

    // Arrears are NOT a charge in the period — that would be the double-bill.
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0].debit).toBe(4100);
  });

  it('FIN-6.4: a line carries the entry effectiveDate when it has one, and only then', async () => {
    mockLedger(ddb, [
      entry({ entryId: 'ob', date: '2026-11-10', debit: 2000, entryType: 'opening_balance', effectiveDate: '2026-04-12' }),
      entry({ entryId: 'k1', date: '2026-11-10', debit: 4100, entryType: 'invoice' }),
    ]);
    accounts.getByAccountId.mockResolvedValue(account({ balance: 6100 }));

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, { from: '2026-11-01', to: '2026-11-30' });

    const byId = new Map(res.lines.map((l) => [l.entryId, l]));
    expect(byId.get('ob')).toMatchObject({ date: '2026-11-10', effectiveDate: '2026-04-12' });
    expect(byId.get('k1')).not.toHaveProperty('effectiveDate');
  });

  it('recomputes each line balance forward, ignoring stored per-entry balances', async () => {
    // Same-date entries come back in uuid order, which need not be write
    // order, so their STORED running balances can read out of sequence.
    // These two are deliberately given nonsense stored balances.
    mockLedger(
      ddb,
      [
        entry({ entryId: 'a', date: '2026-11-10', debit: 4100, balance: 999999 }),
        entry({ entryId: 'b', date: '2026-11-10', credit: 1000, balance: -5 }),
      ],
      [entry({ entryId: 'ob', date: '2026-11-03', debit: 23550, balance: 123456 })],
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-01',
      to: '2026-11-30',
    });

    // previous is SUMMED from the pre-period ledger, so the nonsense stored
    // balances above (999999, -5, 123456) are never read.
    expect(res.previousBalance).toBe(23550);
    expect(res.lines.map((l) => l.balance)).toEqual([27650, 26650]);
    expect(res.lines[res.lines.length - 1].balance).toBe(res.closingBalance);
  });

  it('lists a day in the order it was written, not the uuid order the index returns', async () => {
    // Read in uuid order, the payment comes before its invoice and the
    // running balance dips below zero. The stored balances record the
    // order the entries were written in.
    mockLedger(
      ddb,
      [
        entry({ entryId: '0a', date: '2026-11-11', createdAt: '2026-11-11T21:06:48Z', credit: 61500, balance: 30899, entryType: 'payment' }),
        entry({ entryId: '5f', date: '2026-11-11', createdAt: '2026-11-11T21:06:44Z', debit: 61500, balance: 92399 }),
        entry({ entryId: '9c', date: '2026-11-11', createdAt: '2026-11-11T21:07:41Z', credit: -1000, balance: 31899, entryType: 'refund' }),
        entry({ entryId: 'c6', date: '2026-11-11', createdAt: '2026-11-11T04:00:39Z', debit: 900, balance: 30899 }),
      ],
      [entry({ entryId: 'ob', date: '2026-05-12', debit: 29999 })],
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-01',
      to: '2026-11-30',
    });

    expect(res.lines.map((l) => l.entryId)).toEqual(['c6', '5f', '0a', '9c']);
    expect(res.lines.map((l) => l.balance)).toEqual([30899, 92399, 30899, 31899]);
    expect(res.lines.every((l) => l.balance >= 0)).toBe(true);
    expect(res.lines[0].createdAt).toBe('2026-11-11T04:00:39Z');
  });

  it('orders entries that share a timestamp by their stored balances', async () => {
    // One payment over two invoices, written 1500 then 500 from a balance of
    // 5000. The uuids sort the other way.
    const at = '2026-11-12T03:26:19Z';
    mockLedger(
      ddb,
      [
        entry({ entryId: 'c', date: '2026-11-12', createdAt: at, credit: 500, balance: 3000, entryType: 'payment' }),
        entry({ entryId: 'z', date: '2026-11-12', createdAt: '2026-11-12T09:00:00Z', debit: 100, balance: 3100 }),
        entry({ entryId: 'k', date: '2026-11-12', createdAt: at, credit: 1500, balance: 3500, entryType: 'payment' }),
      ],
      [entry({ entryId: 'ob', date: '2026-11-01', debit: 5000 })],
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-12',
      to: '2026-11-12',
    });

    expect(res.lines.map((l) => l.entryId)).toEqual(['k', 'c', 'z']);
    expect(res.lines.map((l) => l.balance)).toEqual([3500, 3000, 3100]);
  });

  it('keeps a void of a payment on a written-off invoice from dipping below zero', async () => {
    // Invoice 1000, paid 400, the rest written off: balance 0. Voiding the
    // payment writes credit -400 (back to 400) then debit -400 (the invoice is
    // still written off, so back to 0). Read the other way it shows -400.
    const at = '2026-11-12T05:00:00.000Z';
    mockLedger(
      ddb,
      [
        entry({ entryId: 'a', date: '2026-11-12', createdAt: at, debit: -400, balance: 0, entryType: 'write_off', referenceId: 'inv-1' }),
        entry({ entryId: 'b', date: '2026-11-12', createdAt: at, credit: -400, balance: 400, entryType: 'adjustment', referenceId: 'pay-1' }),
      ],
      [
        entry({ entryId: 'i', date: '2026-11-01', debit: 1000, balance: 1000 }),
        entry({ entryId: 'p', date: '2026-11-02', credit: 400, balance: 600 }),
        entry({ entryId: 'w', date: '2026-11-03', debit: -600, balance: 0 }),
      ],
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-12',
      to: '2026-11-12',
    });

    expect(res.lines.map((l) => l.entryId)).toEqual(['b', 'a']);
    expect(res.lines.map((l) => l.balance)).toEqual([400, 0]);
  });

  it('orders entries of one transaction by their place in it', async () => {
    const at = '2026-11-12T05:00:00.000Z';
    mockLedger(
      ddb,
      [
        entry({ entryId: 'a', date: '2026-11-12', createdAt: at, seq: 1, debit: -400, entryType: 'write_off' }),
        entry({ entryId: 'b', date: '2026-11-12', createdAt: at, seq: 0, credit: -400, entryType: 'adjustment' }),
      ],
      [],
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-12',
      to: '2026-11-12',
    });

    expect(res.lines.map((l) => l.entryId)).toEqual(['b', 'a']);
    expect(res.lines.map((l) => l.balance)).toEqual([400, 0]);
  });

  it('orders older entries without seq and newer ones with it on the same day', async () => {
    // Before the deploy: one payment over two invoices, sharing a timestamp,
    // no seq. After it: a void and a write-off numbered 0 and 1.
    const old = '2026-11-12T03:00:00.000Z';
    const fresh = '2026-11-12T08:00:00.000Z';
    mockLedger(
      ddb,
      [
        entry({ entryId: 'z', date: '2026-11-12', createdAt: fresh, seq: 1, debit: -400, balance: 600, entryType: 'write_off' }),
        entry({ entryId: 'c', date: '2026-11-12', createdAt: old, credit: 400, balance: 600, entryType: 'payment' }),
        entry({ entryId: 'a', date: '2026-11-12', createdAt: fresh, seq: 0, credit: -400, balance: 1000, entryType: 'adjustment' }),
        entry({ entryId: 'k', date: '2026-11-12', createdAt: old, credit: 1000, balance: 1000, entryType: 'payment' }),
      ],
      [entry({ entryId: 'ob', date: '2026-11-01', debit: 2000 })],
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-12',
      to: '2026-11-12',
    });

    expect(res.lines.map((l) => l.entryId)).toEqual(['k', 'c', 'a', 'z']);
    expect(res.lines.map((l) => l.balance)).toEqual([1000, 600, 1000, 600]);
  });

  it('still orders entries that carry no createdAt', async () => {
    mockLedger(
      ddb,
      [
        entry({ entryId: 'y', date: '2026-11-12', createdAt: undefined as unknown as string, debit: 100, balance: 300 }),
        entry({ entryId: 'x', date: '2026-11-12', createdAt: undefined as unknown as string, debit: 200, balance: 200 }),
        entry({ entryId: 'w', date: '2026-11-11', createdAt: undefined as unknown as string, debit: 50, balance: 50 }),
      ],
      [],
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-01',
      to: '2026-11-12',
    });

    expect(res.lines.map((l) => l.entryId)).toEqual(['w', 'x', 'y']);
  });

  it('stops at the period end and excludes later activity from the lines', async () => {
    ddb.queryGSI.mockResolvedValue(
      page([
        entry({ entryId: 'in', date: '2026-11-10', debit: 4100 }),
        entry({ entryId: 'out', date: '2026-12-01', debit: 9999 }),
      ]),
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-01',
      to: '2026-11-30',
    });

    expect(res.lines).toHaveLength(1);
    expect(res.periodCharges).toBe(4100);
  });

  it('builds a historical statement without reading anything after the period', async () => {
    // Period ended in Ashoj and the account has moved on since. Closing is
    // built FORWARD from the pre-period sum, so later activity is irrelevant
    // and is never fetched — the old derivation had to subtract it back out.
    mockLedger(
      ddb,
      [entry({ entryId: 'p', date: '2026-10-15', debit: 2550 })],
      [entry({ entryId: 'ob', date: '2026-09-01', debit: 20000 })],
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-10-01',
      to: '2026-10-31',
    });

    expect(res.previousBalance).toBe(20000);
    expect(res.closingBalance).toBe(22550);
    expect(ddb.queryGSI).toHaveBeenCalledTimes(2);
  });

  /**
   * The bug this replaced: `previousBalance` was a residual of
   * `account.balance` (a non-consistent main-table GetItem) and a GSI2 sum
   * (never consistent). Any disagreement between those two read domains was
   * absorbed into it silently, and the reconciliation identity could not
   * detect it because the identity was a tautology of the residual.
   */
  it('derives every figure from the ledger, never from account.balance', async () => {
    // account.balance is deliberately absurd. If any figure still tracks it,
    // the residual derivation has come back.
    accounts.getByAccountId.mockResolvedValue(account({ balance: 999999 }));
    mockLedger(
      ddb,
      [entry({ entryId: 'c', date: '2026-11-10', debit: 4100 })],
      [entry({ entryId: 'ob', date: '2026-11-03', debit: 22550 })],
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-01',
      to: '2026-11-30',
    });

    expect(res.previousBalance).toBe(22550);
    expect(res.closingBalance).toBe(26650);
    expect(res.previousBalance + res.periodCharges - res.periodPayments).toBe(
      res.closingBalance,
    );
  });

  it('warns when the ledger and the account row disagree', async () => {
    // Both are maintained in one TransactWriteItems, so for a statement
    // through today they must agree. A gap is GSI lag or a real defect —
    // either way it should be visible rather than reconciled away.
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    accounts.getByAccountId.mockResolvedValue(account({ balance: 99999 }));
    mockLedger(ddb, [], [entry({ entryId: 'ob', date: '2020-01-01', debit: 100 })]);

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-01',
      to: new Date().toISOString().slice(0, 10),
    });

    expect(res.closingBalance).toBe(100);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/account\.balance/));
    warn.mockRestore();
  });

  it('reads the period from GSI2 in date order, narrowed to this account', async () => {
    await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-01',
      to: '2026-11-30',
    });

    const call = ddb.queryGSI.mock.calls[0];
    expect(call[1]).toBe('GSI2');
    expect(call[5]).toContain('studentAccountId = :accountId');
    expect(call[6]).toMatchObject({ ':accountId': ACCOUNT_ID });
    expect(call[9]).toBe(true); // ascending
  });

  /**
   * GSI2 is an OVERLOADED index: a student's partition holds LEDGER, PAYMENT,
   * INVOICE, CREDIT_NOTE, BILLING_ACCOUNT and AGREEMENT rows keyed
   * `{entityType}#{date}`. `PAYMENT#…` sorts AFTER `LEDGER#…` (P > L), so a
   * lower-bound-only key condition (`>= 'LEDGER#{from}'`) pulls in every
   * payment the student has ever made, of any date — and those rows carry
   * `studentAccountId` too, so they survive that filter. Arriving here as
   * ledger entries with no `date`/`debit`/`credit`, they turn every total
   * into NaN and make the PDF throw.
   *
   * These cases pin the two things that prevent it. They assert the QUERY,
   * not the result, because the exclusion happens in DynamoDB — a spec that
   * mocks `queryGSI` with hand-built ledger rows can never observe it.
   */
  describe('the GSI2 key range stays inside LEDGER rows', () => {
    it('bounds the period sweep at BOTH ends', async () => {
      await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
        from: '2026-11-01',
        to: '2026-11-30',
      });

      const [, , , skValue, , , , , , , , skBetween] = ddb.queryGSI.mock.calls[0];
      expect(skBetween).toEqual({
        lower: 'LEDGER#2026-11-01',
        // `~` sorts after every LEDGER#2026-11-30#{uuid}, so same-day entries
        // are included and PAYMENT#… is excluded.
        upper: 'LEDGER#2026-11-30~',
      });
      // A lone lower bound is the bug; there must be no unbounded skValue.
      expect(skValue).toBeUndefined();
    });

    it('bounds the pre-period sweep so entries dated `from` are excluded', async () => {
      mockLedger(ddb, [], []);

      await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
        from: '2026-10-01',
        to: '2026-10-31',
      });

      const [, , , skValue, , , , , , , , skBetween] = ddb.queryGSI.mock.calls[1];
      // The upper bound carries no `#uuid`, so it sorts BEFORE every
      // `LEDGER#2026-10-01#{uuid}`: the period's own entries belong to the
      // period sweep, and counting them here would double them.
      expect(skBetween).toEqual({ lower: 'LEDGER#', upper: 'LEDGER#2026-10-01' });
      expect(skValue).toBeUndefined();
    });

    it('asserts the entity type in the filter as defence in depth', async () => {
      await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);

      const call = ddb.queryGSI.mock.calls[0];
      expect(call[5]).toContain('entityType = :entityType');
      expect(call[6]).toMatchObject({ ':entityType': 'LEDGER_ENTRY' });
    });
  });

  it('rejects an inverted period', async () => {
    await expect(
      service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
        from: '2026-11-30',
        to: '2026-11-01',
      }),
    ).rejects.toMatchObject({ status: 400, response: { code: 'STATEMENT_INVALID_PERIOD' } });
  });

  it.each([
    ['2026-11-9', 'unpadded day'],
    ['2026-9-05', 'unpadded month'],
    ['11/09/2026', 'a different format entirely'],
    ['not-a-date', 'nonsense'],
  ])('rejects %s (%s) instead of silently producing a wrong period', async (bad) => {
    // A raw string comparison treats '2026-11-9' as GREATER than '2026-11-10',
    // so it would widen the key range and fold later activity into the
    // period. Fail loudly instead.
    await expect(
      service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, { to: bad }),
    ).rejects.toMatchObject({ status: 400, response: { code: 'STATEMENT_INVALID_PERIOD' } });
  });

  it('marks the statement truncated when the pre-period sweep is incomplete', async () => {
    // An unread remainder understates `previousBalance`, and closing is built
    // forward from it, so every figure shifts — worse than a short `lines`
    // array. Call 0 is the period (clean); call 1 onward is `sumBefore`, here
    // paging without end.
    ddb.queryGSI
      .mockResolvedValueOnce(page([]))
      .mockResolvedValue(page([entry({ date: '2020-01-01', debit: 1 })], 'eyJrIjoxfQ=='));

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-10-01',
      to: '2026-10-31',
    });

    expect(res.truncated).toBe(true);
  });

  it('carries the authoritative full name and grade', async () => {
    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);

    expect(res.studentFullName).toBe('ABISHEK KUMAR THAKUR');
    expect(res.gradeLevel).toBe('9');
  });

  it("carries the tenant's configured currency", async () => {
    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);
    expect(res.currency).toBe('NPR');
  });

  it('refuses to print a statement when the school currency cannot be read', async () => {
    identity.getTenantCurrency.mockResolvedValue(null);

    await expect(service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx)).rejects.toMatchObject({
      response: { code: 'TENANT_CURRENCY_UNKNOWN' },
    });
  });

  it('degrades to the stored name when the directory lookup fails', async () => {
    identity.getStudentDirectoryBySchool.mockRejectedValue(new Error('identity down'));

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);

    expect(res.studentName).toBe('ABISHEK THAKUR');
    expect(res.studentFullName).toBeUndefined();
  });

  it('defaults the period to the current month through today', async () => {
    const today = new Date().toISOString().slice(0, 10);

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);

    expect(res.periodTo).toBe(today);
    expect(res.periodFrom).toBe(`${today.slice(0, 7)}-01`);
  });

  describe('the school day, not the UTC day', () => {
    // 2026-11-30T18:45Z is 00:30 on 1 December in Kathmandu (UTC+05:45).
    beforeEach(() => {
      jest.useFakeTimers({
        now: new Date('2026-11-30T18:45:00Z'),
        doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
      });
    });
    afterEach(() => jest.useRealTimers());

    it('ends the default period on the Kathmandu day, starting a new month', async () => {
      identity.getTenantTimezone.mockResolvedValue('Asia/Kathmandu');

      const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);

      expect(res.periodTo).toBe('2026-12-01');
      expect(res.periodFrom).toBe('2026-12-01');
    });

    it('FIN-8.4: dates the statement on the Kathmandu day just after midnight', async () => {
      // 18:15:30Z is 00:00:30 on 1 December in Kathmandu; UTC is still 30 November.
      jest.setSystemTime(new Date('2026-11-30T18:15:30Z'));
      identity.getTenantTimezone.mockResolvedValue('Asia/Kathmandu');
      mockLedger(ddb, [
        entry({ entryId: 'ob', date: '2026-12-01', debit: 2000, entryType: 'opening_balance', effectiveDate: '2026-10-29' }),
      ]);
      accounts.getByAccountId.mockResolvedValue(account({ balance: 2000 }));

      const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);

      expect(res.statementDate).toBe('2026-12-01');
      expect(res.generatedAt).toBe('2026-11-30T18:15:30.000Z');
      expect(res.periodTo).toBe('2026-12-01');
      expect(res.lines[0]).toMatchObject({ date: '2026-12-01', effectiveDate: '2026-10-29' });
    });

    it('FIN-8.4: one minute before Kathmandu midnight is still the previous day', async () => {
      jest.setSystemTime(new Date('2026-11-30T18:14:00Z'));
      identity.getTenantTimezone.mockResolvedValue('Asia/Kathmandu');

      const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);

      expect(res.statementDate).toBe('2026-11-30');
    });

    it('falls back to the UTC day when the tenant timezone is unknown', async () => {
      identity.getTenantTimezone.mockResolvedValue(null);

      const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);

      expect(res.periodTo).toBe('2026-11-30');
      expect(res.periodFrom).toBe('2026-11-01');
      expect(res.statementDate).toBe('2026-11-30');
    });
  });

  it('flags truncated rather than silently reporting a partial period', async () => {
    // Every page full and always another cursor → the walk hits its ceiling.
    ddb.queryGSI.mockResolvedValue(
      page([entry({ date: '2026-11-10', debit: 1 })], 'eyJrIjoxfQ=='),
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-01',
      to: '2026-11-30',
    });

    expect(res.truncated).toBe(true);
  });

  it('omits openingBalanceRemaining for an account that never had one', async () => {
    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);
    expect(res.openingBalanceRemaining).toBeUndefined();

    accounts.getByAccountId.mockResolvedValue(account({ openingBalanceRemaining: 22550 }));
    const withOpening = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);
    expect(withOpening.openingBalanceRemaining).toBe(22550);
  });
  it('FIN-8.1: splits the period totals by kind, and the parts add up to them', async () => {
    // The F-12 shape: receipts net of a void and a refund, charges net of a
    // write-off and a cancellation, plus an opening balance posted in the period.
    mockLedger(ddb, [
      entry({ entryId: 'ob', debit: 5000, entryType: 'opening_balance', effectiveDate: '2026-10-29' }),
      entry({ entryId: 'i1', debit: 4100, entryType: 'invoice' }),
      entry({ entryId: 'i2', debit: 3000, entryType: 'invoice' }),
      entry({ entryId: 'wo', debit: -3000, entryType: 'write_off' }),
      entry({ entryId: 'cx', debit: -500, entryType: 'adjustment' }),
      entry({ entryId: 'p1', credit: 4100, entryType: 'payment' }),
      entry({ entryId: 'p2', credit: 1000, entryType: 'payment' }),
      entry({ entryId: 'vd', credit: -1000, entryType: 'adjustment' }),
      entry({ entryId: 'rf', credit: -250.5, entryType: 'refund' }),
    ]);
    accounts.getByAccountId.mockResolvedValue(account({ balance: 4750.5 }));

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, { from: '2026-11-01', to: '2026-11-30' });

    expect(res).toMatchObject({
      grossCharges: 12100,
      adjustments: -500,
      writeOffs: -3000,
      grossReceipts: 5100,
      creditAdjustments: 0,
      voids: -1000,
      refunds: -250.5,
      periodCharges: 8600,
      periodPayments: 3849.5,
      closingBalance: 4750.5,
    });
    expect(res.grossCharges! + res.adjustments! + res.writeOffs!).toBe(res.periodCharges);
    expect(res.grossReceipts! + res.creditAdjustments! + res.voids! + res.refunds!).toBe(res.periodPayments);
  });

  it('FIN-8.1 review M1: an old opening reduction written as a credit is not a receipt', async () => {
    // Before FIN-6.2 a downward opening revision was a positive `adjustment`
    // credit (OPENING_REVISION_AS_CREDIT in the reconciliation).
    mockLedger(ddb, [
      entry({ entryId: 'ob', debit: 22550, entryType: 'opening_balance' }),
      entry({ entryId: 'rv', credit: 2550, entryType: 'adjustment', description: 'Opening balance revision: 22550 to 20000' }),
      entry({ entryId: 'p1', credit: 5000, entryType: 'payment' }),
    ]);
    accounts.getByAccountId.mockResolvedValue(account({ balance: 15000 }));

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, { from: '2026-11-01', to: '2026-11-30' });

    expect(res).toMatchObject({
      grossReceipts: 5000,
      creditAdjustments: 2550,
      voids: 0,
      refunds: 0,
      periodPayments: 7550,
      closingBalance: 15000,
    });
  });

  it('FIN-8.1: an empty period reports every breakdown field as zero', async () => {
    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, { from: '2026-11-01', to: '2026-11-30' });
    expect(res).toMatchObject({
      grossCharges: 0, adjustments: 0, writeOffs: 0, grossReceipts: 0, creditAdjustments: 0, voids: 0, refunds: 0,
    });
  });

  describe('getStatementPdf line cap', () => {
    const lines = (n: number) =>
      Array.from({ length: n }, (_, i) => entry({ entryId: `e${i}`, debit: 100, entryType: 'invoice' }));

    it('refuses a statement over the cap with a typed 422 before fetching branding or rendering', async () => {
      identity.getBranding = jest.fn();
      identity.getCurrentTemplate = jest.fn();
      mockLedger(ddb, lines(STATEMENT_PDF_MAX_LINES + 1));

      const err = await service
        .getStatementPdf(SCHOOL_ID, ACCOUNT_ID, ctx, { from: '2026-11-01', to: '2026-11-30' })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(UnprocessableEntityException);
      expect((err as UnprocessableEntityException).getStatus()).toBe(422);
      expect((err as UnprocessableEntityException).getResponse()).toEqual({
        code: 'STATEMENT_TOO_LONG',
        message: expect.stringContaining('shorter period'),
        lineCount: STATEMENT_PDF_MAX_LINES + 1,
        maxLines: STATEMENT_PDF_MAX_LINES,
      });
      expect(identity.getBranding).not.toHaveBeenCalled();
      expect(identity.getCurrentTemplate).not.toHaveBeenCalled();
    });

    it('still serves the JSON statement over the cap', async () => {
      mockLedger(ddb, lines(STATEMENT_PDF_MAX_LINES + 1));
      const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, { from: '2026-11-01', to: '2026-11-30' });
      expect(res.lines).toHaveLength(STATEMENT_PDF_MAX_LINES + 1);
    });

    it('passes a statement at the cap through to the render', async () => {
      identity.getBranding = jest.fn().mockRejectedValue(new Error('stop here'));
      identity.getCurrentTemplate = jest.fn().mockRejectedValue(new Error('template reached'));
      identity.getSchoolName = jest.fn().mockResolvedValue(null);
      mockLedger(ddb, lines(STATEMENT_PDF_MAX_LINES));

      await expect(
        service.getStatementPdf(SCHOOL_ID, ACCOUNT_ID, ctx, { from: '2026-11-01', to: '2026-11-30' }),
      ).rejects.toThrow('template reached');
    });

    it('puts the check address on the printed statement', async () => {
      identity.getBranding = jest.fn().mockResolvedValue({ branding: null });
      identity.getCurrentTemplate = jest.fn().mockResolvedValue({
        templateConfig: statementDescriptor.defaults('GENERIC', 'en-US'),
      });
      identity.getSchoolName = jest.fn().mockResolvedValue('Test Valley School');
      const mark = jest.fn().mockResolvedValue('https://example.test/verify/abc');
      (service as any).paperCheck = { mark };
      const draw = jest.spyOn(reactPdf(), 'renderToBuffer').mockResolvedValue(Buffer.from('%PDF'));
      mockLedger(ddb, lines(1));

      await service.getStatementPdf(SCHOOL_ID, ACCOUNT_ID, ctx, { from: '2026-11-01', to: '2026-11-30' });

      expect((draw.mock.calls.at(-1)![0] as any).props.data.check).toEqual({ url: 'https://example.test/verify/abc' });
      expect(mark).toHaveBeenCalledWith(expect.objectContaining({ kind: 'statement' }), ctx);
      draw.mockRestore();
    }, 30_000);
  });
});
