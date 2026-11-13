/**
 * Ledger entries are dated by the school's local day. A Kathmandu
 * (UTC+05:45) payment recorded at 00:30 used to be dated the UTC day before,
 * which put it in the wrong day, and at a month end the wrong month, on
 * statements and the account page.
 */

import { StudentAccountsService } from './student-accounts.service';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import type { RequestContext } from '../common/entities/base.entity';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const SCHOOL_ID = '22222222-2222-4222-8222-222222222222';
const STUDENT_ID = '33333333-3333-4333-8333-333333333333';
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '55555555-5555-4555-8555-555555555555';

// 00:30 on 1 December in Kathmandu; still 30 November in UTC.
const KATHMANDU_0030 = new Date('2026-11-30T18:45:00Z');

function account(): BillingAccountEntity {
  return {
    tenantId: TENANT_ID,
    entityKey: `BILLING_ACCOUNT#${SCHOOL_ID}#${STUDENT_ID}`,
    entityType: 'BILLING_ACCOUNT',
    accountId: ACCOUNT_ID,
    studentId: STUDENT_ID,
    schoolId: SCHOOL_ID,
    studentName: 'Aakriti Sharma',
    balance: 4100,
    totalPaid: 0,
    lastPaymentDate: null,
    gsi1pk: `TENANT#${TENANT_ID}#SCHOOL#${SCHOOL_ID}`,
    gsi1sk: 'BILLING_ACCOUNT#AAKRITI SHARMA',
    gsi2pk: `TENANT#${TENANT_ID}#STUDENT#${STUDENT_ID}`,
    gsi2sk: `BILLING_ACCOUNT#${SCHOOL_ID}`,
    createdAt: '2026-04-12T00:00:00Z',
    createdBy: USER_ID,
    updatedAt: '2026-04-12T00:00:00Z',
    updatedBy: USER_ID,
    version: 3,
  };
}

const ctx: RequestContext = {
  tenantId: TENANT_ID,
  userId: USER_ID,
  jwtToken: 'jwt-token',
  email: 'op@example.com',
  role: 'Accountant',
};

describe('ledger entries are dated by the school day', () => {
  let getTenantTimezone: jest.Mock;
  let service: StudentAccountsService;

  beforeEach(() => {
    jest.useFakeTimers({
      now: KATHMANDU_0030,
      doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
    });
    getTenantTimezone = jest.fn().mockResolvedValue('Asia/Kathmandu');
    service = new StudentAccountsService(
      { getTableName: () => 'edforge-finance-basic' } as any,
      { getTenantTimezone } as any,
      { emit: jest.fn() } as any,
    );
  });

  afterEach(() => jest.useRealTimers());

  it('a payment at 00:30 Kathmandu time is dated that day, in the new month', async () => {
    const { ledgerEntry, items } = await service.buildLedgerEntryTransactItems(
      account(),
      'payment',
      'payment-1',
      'Payment RCP-0001',
      0,
      4100,
      ctx,
    );

    expect(getTenantTimezone).toHaveBeenCalledWith(ctx);
    expect(ledgerEntry.date).toBe('2026-12-01');
    expect(ledgerEntry.gsi2sk).toBe(`LEDGER#2026-12-01#${ledgerEntry.entryId}`);
    expect((items[1] as any).Update.ExpressionAttributeValues[':payDate']).toBe('2026-12-01');
    // The audit timestamp stays an instant in UTC.
    expect(ledgerEntry.createdAt).toBe('2026-11-30T18:45:00.000Z');
  });

  it('every entry of a composite write carries the Kathmandu day', async () => {
    const { ledgerEntries, items } = await service.buildCompositeLedgerTransactItems(
      account(),
      [
        { entryType: 'payment', referenceId: 'p', description: 'invoice', debit: 0, credit: 3000 },
        { entryType: 'payment', referenceId: 'p', description: 'opening', debit: 0, credit: 1100 },
      ],
      ctx,
    );

    expect(ledgerEntries.map((e) => e.date)).toEqual(['2026-12-01', '2026-12-01']);
    expect(ledgerEntries.map((e) => e.gsi2sk.slice(0, 18))).toEqual([
      'LEDGER#2026-12-01#',
      'LEDGER#2026-12-01#',
    ]);
    const update = (items[items.length - 1] as any).Update;
    expect(update.ExpressionAttributeValues[':payDate']).toBe('2026-12-01');
  });

  it('an invoice issued at 00:30 is dated that day too', async () => {
    const { ledgerEntry } = await service.buildLedgerEntryTransactItems(
      account(),
      'invoice',
      'invoice-1',
      'Invoice INV-0001 issued',
      4100,
      0,
      ctx,
    );
    expect(ledgerEntry.date).toBe('2026-12-01');
  });

  describe('a write that straddles Kathmandu midnight', () => {
    // 23:59:59.5 Kathmandu; the timezone lookup returns after midnight.
    const BEFORE_MIDNIGHT = '2026-11-30T18:14:59.500Z';

    beforeEach(() => {
      jest.setSystemTime(new Date(BEFORE_MIDNIGHT));
      getTenantTimezone.mockImplementation(async () => {
        jest.setSystemTime(new Date('2026-11-30T18:15:00.500Z'));
        return 'Asia/Kathmandu';
      });
    });

    it('dates a single entry by the day of its createdAt', async () => {
      const { ledgerEntry } = await service.buildLedgerEntryTransactItems(
        account(),
        'payment',
        'payment-1',
        'Payment RCP-0001',
        0,
        4100,
        ctx,
      );
      expect(ledgerEntry.createdAt).toBe(BEFORE_MIDNIGHT);
      expect(ledgerEntry.date).toBe('2026-11-30');
    });

    it('dates composite entries by the day of their createdAt', async () => {
      const { ledgerEntries } = await service.buildCompositeLedgerTransactItems(
        account(),
        [{ entryType: 'payment', referenceId: 'p', description: 'invoice', debit: 0, credit: 4100 }],
        ctx,
      );
      expect(ledgerEntries[0].createdAt).toBe(BEFORE_MIDNIGHT);
      expect(ledgerEntries[0].date).toBe('2026-11-30');
    });
  });

  it('falls back to the UTC day when identity cannot give a timezone', async () => {
    getTenantTimezone.mockResolvedValue(null);

    const { ledgerEntry } = await service.buildLedgerEntryTransactItems(
      account(),
      'payment',
      'payment-1',
      'Payment RCP-0001',
      0,
      4100,
      ctx,
    );

    expect(ledgerEntry.date).toBe('2026-11-30');
  });
});

describe('FIN-3.16 — the tenant zone is snapshotted for jobs without a token', () => {
  it('writes TENANT_TIMEZONE once per zone change, and a failed write never blocks the caller', async () => {
    const putItem = jest.fn().mockResolvedValue(undefined);
    const getTenantTimezone = jest.fn().mockResolvedValue('Asia/Kathmandu');
    const service = new StudentAccountsService(
      { getTableName: () => 't', getClient: jest.fn().mockResolvedValue({}), putItem } as any,
      { getTenantTimezone } as any,
      { emit: jest.fn() } as any,
    );
    await service.tenantTimezone(ctx);
    await service.tenantTimezone(ctx);
    await new Promise((r) => setImmediate(r));
    expect(putItem).toHaveBeenCalledTimes(1);
    expect(putItem.mock.calls[0][1]).toMatchObject({
      tenantId: TENANT_ID, entityKey: 'TENANT_TIMEZONE', entityType: 'TENANT_TIMEZONE', timeZone: 'Asia/Kathmandu',
    });

    getTenantTimezone.mockResolvedValue('Asia/Kolkata');
    putItem.mockRejectedValueOnce(new Error('throttled'));
    await expect(service.tenantTimezone(ctx)).resolves.toBe('Asia/Kolkata');
    await new Promise((r) => setImmediate(r));
    // The failed write is retried on the next call.
    await service.tenantTimezone(ctx);
    await new Promise((r) => setImmediate(r));
    expect(putItem).toHaveBeenCalledTimes(3);
  });
});
