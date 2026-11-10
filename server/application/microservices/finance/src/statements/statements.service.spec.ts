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
 * and that the numbers are derived from `account.balance` (atomically
 * maintained alongside every ledger write) rather than from any individual
 * entry's stored running balance.
 */

import { StatementsService } from './statements.service';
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
    };
    accounts = { getByAccountId: jest.fn().mockResolvedValue(account()) };
    identity = {
      getStudentDirectoryBySchool: jest
        .fn()
        .mockResolvedValue(
          new Map([[STUDENT_ID, { fullName: 'ABISHEK KUMAR THAKUR', gradeLevel: '9' }]]),
        ),
      getWorkspaceSettings: jest
        .fn()
        .mockResolvedValue({ regional: { defaultCurrency: 'NPR' } }),
    };
    service = new StatementsService(
      ddb,
      accounts,
      identity,
      // PdfLogoOptimizerService — only the PDF path uses it.
      { optimize: jest.fn() } as any,
    );
  });

  it("restates the pilot's arrears instead of re-charging them", async () => {
    // Arrears of 22,550 were carried in as an opening balance before the
    // period; Kartik's tuition of 4,100 is the only charge inside it.
    ddb.queryGSI.mockResolvedValue(
      page([
        entry({
          entryId: 'k1',
          date: '2026-11-10',
          debit: 4100,
          description: 'Kartik tuition',
          entryType: 'invoice',
        }),
      ]),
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

  it('recomputes each line balance forward, ignoring stored per-entry balances', async () => {
    // Same-date entries come back in uuid order, which need not be write
    // order, so their STORED running balances can read out of sequence.
    // These two are deliberately given nonsense stored balances.
    ddb.queryGSI.mockResolvedValue(
      page([
        entry({ entryId: 'a', date: '2026-11-10', debit: 4100, balance: 999999 }),
        entry({ entryId: 'b', date: '2026-11-10', credit: 1000, balance: -5 }),
      ]),
    );

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-11-01',
      to: '2026-11-30',
    });

    // balance 26650 = previous + 4100 − 1000 → previous = 23550
    expect(res.previousBalance).toBe(23550);
    expect(res.lines.map((l) => l.balance)).toEqual([27650, 26650]);
    expect(res.lines[res.lines.length - 1].balance).toBe(res.closingBalance);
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

  it('subtracts post-period activity for a historical statement', async () => {
    // Period ended in Ashoj; the account balance since moved on. The
    // statement must show the balance AS OF the period end, not today's.
    ddb.queryGSI
      .mockResolvedValueOnce(page([entry({ entryId: 'p', date: '2026-10-15', debit: 2550 })]))
      .mockResolvedValueOnce(page([entry({ entryId: 'later', date: '2026-11-10', debit: 4100 })]));

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
      from: '2026-10-01',
      to: '2026-10-31',
    });

    // account.balance 26650 − 4100 posted after the period = 22550 closing.
    expect(res.closingBalance).toBe(22550);
    expect(res.previousBalance).toBe(20000);
    expect(ddb.queryGSI).toHaveBeenCalledTimes(2);
  });

  it('skips the post-period query when the statement runs up to today', async () => {
    const today = new Date().toISOString().slice(0, 10);

    await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, { from: '2026-01-01', to: today });

    expect(ddb.queryGSI).toHaveBeenCalledTimes(1);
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

    it('bounds the post-period sweep at both ends too', async () => {
      ddb.queryGSI
        .mockResolvedValueOnce(page([]))
        .mockResolvedValueOnce(page([]));

      await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, {
        from: '2026-10-01',
        to: '2026-10-31',
      });

      const [, , , skValue, , , , , , , , skBetween] = ddb.queryGSI.mock.calls[1];
      expect(skBetween).toEqual({ lower: 'LEDGER#2026-10-31~', upper: 'LEDGER#~' });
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
    ).rejects.toMatchObject({ status: 400 });
  });

  it.each([
    ['2026-11-9', 'unpadded day'],
    ['2026-9-05', 'unpadded month'],
    ['11/09/2026', 'a different format entirely'],
    ['not-a-date', 'nonsense'],
  ])('rejects %s (%s) instead of silently producing a wrong period', async (bad) => {
    // A raw string comparison treats '2026-11-9' as GREATER than '2026-11-10',
    // which would skip the post-period query and report today's balance as a
    // past period's closing balance. Fail loudly instead.
    await expect(
      service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx, { to: bad }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('marks the statement truncated when the post-period sweep is incomplete', async () => {
    // closingBalance is account.balance minus this delta, so an unread
    // remainder shifts every figure — worse than a short `lines` array.
    ddb.queryGSI
      .mockResolvedValueOnce(page([]))
      .mockResolvedValue(page([entry({ date: '2026-12-01', debit: 1 })], 'eyJrIjoxfQ=='));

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

  it('falls back to the canonical default currency when settings are unavailable', async () => {
    // `getWorkspaceSettings` is fail-soft and returns null on an identity
    // outage. The fallback is shared-types' FALLBACK_DEFAULTS, never a
    // hardcoded country guess.
    identity.getWorkspaceSettings.mockResolvedValue(null);

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);

    expect(res.currency).toBe('USD');
    expect(res.closingBalance).toBe(26650);
  });

  it('degrades to the stored name when the directory lookup fails', async () => {
    identity.getStudentDirectoryBySchool.mockRejectedValue(new Error('identity down'));

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);

    expect(res.studentName).toBe('ABISHEK THAKUR');
    expect(res.studentFullName).toBeUndefined();
    expect(res.closingBalance).toBe(26650);
  });

  it('defaults the period to the current month through today', async () => {
    const today = new Date().toISOString().slice(0, 10);

    const res = await service.getStatement(SCHOOL_ID, ACCOUNT_ID, ctx);

    expect(res.periodTo).toBe(today);
    expect(res.periodFrom).toBe(`${today.slice(0, 7)}-01`);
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
});
