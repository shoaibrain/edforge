/**
 * `StudentAccountsService` — keyed student lookup + school-wide summary.
 *
 * D5 — `list({ studentId })` resolves THAT student's account by key.
 *
 * The opening-balance editor in Academics was invisible for most of the
 * pilot's roll because it resolved a student's account by name-searching a
 * paginated list: `searchTerm` filters only the rows already fetched, so a
 * student outside the alphabetically-first page came back empty and the UI
 * concluded no account existed. The canonical key is (schoolId, studentId),
 * so the lookup is one GetItem — independent of roll size, page size,
 * alphabetical position, and how the name is spelled.
 *
 * `getSummary` — school-wide aggregates for the accounts header, which
 * previously counted only the rows loaded so far.
 */

import { StudentAccountsService } from './student-accounts.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';

const ctx = {
  tenantId: 'tenant-x',
  userId: 'user-1',
  role: 'TenantAdmin',
  jwtToken: 'jwt-x',
} as any;

const SCHOOL_ID = 'school-a';

function account(overrides: Partial<BillingAccountEntity> = {}): BillingAccountEntity {
  return {
    tenantId: 'tenant-x',
    entityKey: 'x',
    entityType: 'BILLING_ACCOUNT',
    accountId: 'acc-1',
    studentId: 'stu-1',
    schoolId: SCHOOL_ID,
    studentName: 'AAKASH THAPA',
    balance: 0,
    totalPaid: 0,
    lastPaymentDate: null,
    createdAt: '2026-11-01T00:00:00Z',
    createdBy: 'u',
    updatedAt: '2026-11-01T00:00:00Z',
    updatedBy: 'u',
    version: 1,
    ...overrides,
  } as BillingAccountEntity;
}

describe('StudentAccountsService — keyed lookup + summary', () => {
  let service: StudentAccountsService;
  let ddb: any;
  let identity: any;

  beforeEach(() => {
    ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(null),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    };
    identity = {
      // Empty directory → enrichment is a no-op, keeping these cases focused.
      getStudentDirectoryBySchool: jest.fn().mockResolvedValue(new Map()),
    };
    service = new StudentAccountsService(ddb, identity);
  });

  describe('list({ studentId }) — D5', () => {
    it('reads the account by its canonical key, never scanning the list', async () => {
      const entity = account({ studentId: 'stu-late', accountId: 'acc-late' });
      ddb.getItem.mockResolvedValue(entity);

      const res = await service.list(SCHOOL_ID, ctx, { studentId: 'stu-late' });

      expect(ddb.getItem).toHaveBeenCalledWith(
        expect.anything(),
        ctx.tenantId,
        EntityKeyBuilder.billingAccount(SCHOOL_ID, 'stu-late'),
      );
      // The GSI1 page scan — the thing that hid the editor — must not run.
      // The only index read is this student's own invoices (#1612 overdueAmount).
      expect(ddb.queryGSI.mock.calls.map((c: unknown[]) => [c[1], c[2]])).toEqual([['GSI2', 'TENANT#tenant-x#STUDENT#stu-late']]);
      expect(res.items).toHaveLength(1);
      expect(res.items[0].id).toBe('acc-late');
      expect(res.hasMore).toBe(false);
    });

    it('resolves a student who would sort far beyond the first page', async () => {
      // The regression: "YUNISH SAH" is nowhere near the first 50 accounts
      // ordered by BILLING_ACCOUNT#{studentName}. Keyed lookup does not care.
      ddb.getItem.mockResolvedValue(
        account({ studentId: 'stu-y', accountId: 'acc-y', studentName: 'YUNISH SAH' }),
      );

      const res = await service.list(SCHOOL_ID, ctx, { studentId: 'stu-y' });

      expect(res.items).toHaveLength(1);
      expect(res.items[0].studentId).toBe('stu-y');
    });

    it('returns an empty list — not an error — when the student has no account', async () => {
      ddb.getItem.mockResolvedValue(null);
      const res = await service.list(SCHOOL_ID, ctx, { studentId: 'stu-none' });
      expect(res.items).toEqual([]);
      expect(res.hasMore).toBe(false);
    });
  });

  describe('getSummary — D4', () => {
    const summaryOf = (items: BillingAccountEntity[]) =>
      ddb.queryGSI.mockResolvedValue({ items, hasMore: false });

    it('returns zeros for a school with no accounts', async () => {
      summaryOf([]);
      await expect(service.getSummary(SCHOOL_ID, ctx)).resolves.toEqual({
        totalAccounts: 0,
        accountsWithBalance: 0,
        accountsFullyPaid: 0,
        totalOutstanding: 0,
        totalPaid: 0,
        truncated: false,
      });
    });

    it('counts balances and sums only what is owed', async () => {
      summaryOf([
        account({ balance: 26650, totalPaid: 0 }),
        account({ balance: 4100, totalPaid: 1000 }),
        account({ balance: 0, totalPaid: 5000 }),
      ]);

      const s = await service.getSummary(SCHOOL_ID, ctx);
      expect(s.totalAccounts).toBe(3);
      expect(s.accountsWithBalance).toBe(2);
      expect(s.totalOutstanding).toBe(30750);
      expect(s.totalPaid).toBe(6000);
    });

    it('a never-invoiced student is neither owing nor fully paid', async () => {
      // Zero balance AND zero payments — counting them as "fully paid" would
      // report an onboarding school as fully collected on day one.
      summaryOf([
        account({ balance: 0, totalPaid: 0 }),
        account({ balance: 0, totalPaid: 2500 }),
        account({ balance: 500, totalPaid: 0 }),
      ]);

      const s = await service.getSummary(SCHOOL_ID, ctx);
      expect(s.totalAccounts).toBe(3);
      expect(s.accountsFullyPaid).toBe(1);
      expect(s.accountsWithBalance).toBe(1);
      // Deliberately not a partition: the never-invoiced student is in neither.
      expect(s.accountsFullyPaid + s.accountsWithBalance).toBe(2);
    });

    it('a credit balance counts as fully paid, never as negative outstanding', async () => {
      summaryOf([account({ balance: -250, totalPaid: 3000 })]);
      const s = await service.getSummary(SCHOOL_ID, ctx);
      expect(s.accountsFullyPaid).toBe(1);
      expect(s.totalOutstanding).toBe(0);
    });

    it('aggregates across pages', async () => {
      ddb.queryGSI
        .mockResolvedValueOnce({
          items: [account({ balance: 100, totalPaid: 0 })],
          lastEvaluatedKey: Buffer.from('{}').toString('base64'),
          hasMore: true,
        })
        .mockResolvedValueOnce({ items: [account({ balance: 200, totalPaid: 0 })], hasMore: false });

      const s = await service.getSummary(SCHOOL_ID, ctx);
      expect(ddb.queryGSI.mock.calls.filter((c: any[]) => c[3] === 'BILLING_ACCOUNT')).toHaveLength(2);
      expect(s.totalAccounts).toBe(2);
      expect(s.totalOutstanding).toBe(300);
      expect(s.truncated).toBe(false);
    });

    it('flags truncated rather than silently under-reporting at the page ceiling', async () => {
      // Always hands back another cursor → the scan hits its bound.
      ddb.queryGSI.mockResolvedValue({
        items: [account({ balance: 10, totalPaid: 0 })],
        lastEvaluatedKey: Buffer.from('{}').toString('base64'),
        hasMore: true,
      });

      const s = await service.getSummary(SCHOOL_ID, ctx);
      expect(s.truncated).toBe(true);
    });
  });
});
