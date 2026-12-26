/**
 * StudentAccountsService.setOpeningBalance —
 * Pilot Onboarding Hardening Sprint PD.1.4
 *
 * Pins the first-time-set + revision + idempotent-no-op + validation
 * + concurrency paths. All side effects (ledger entry, account update,
 * ledger audit row) verified through mocked DDB.
 */

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { StudentAccountsService } from './student-accounts.service';
import type { BillingAccountEntity, BillingAccountLookupEntity } from '../common/entities/billing-account.entity';
import type { RequestContext } from '../common/entities/base.entity';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const SCHOOL_ID = '22222222-2222-4222-8222-222222222222';
const STUDENT_ID = '33333333-3333-4333-8333-333333333333';
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '55555555-5555-4555-8555-555555555555';

function makeAccount(overrides: Partial<BillingAccountEntity> = {}): BillingAccountEntity {
  return {
    tenantId: TENANT_ID,
    entityKey: `BILLING_ACCOUNT#${SCHOOL_ID}#${STUDENT_ID}`,
    entityType: 'BILLING_ACCOUNT',
    accountId: ACCOUNT_ID,
    studentId: STUDENT_ID,
    schoolId: SCHOOL_ID,
    studentName: 'Aakriti Sharma',
    balance: 0,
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
    version: 1,
    ...overrides,
  };
}

function makeLookup(): BillingAccountLookupEntity {
  return {
    tenantId: TENANT_ID,
    entityKey: `ACCOUNT#${ACCOUNT_ID}`,
    entityType: 'BILLING_ACCOUNT_LOOKUP',
    accountId: ACCOUNT_ID,
    schoolId: SCHOOL_ID,
    studentId: STUDENT_ID,
    billingAccountKey: `BILLING_ACCOUNT#${SCHOOL_ID}#${STUDENT_ID}`,
    createdAt: '2026-04-12T00:00:00Z',
    createdBy: USER_ID,
    updatedAt: '2026-04-12T00:00:00Z',
    updatedBy: USER_ID,
    version: 1,
  };
}

function makeCtx(): RequestContext {
  return {
    tenantId: TENANT_ID,
    userId: USER_ID,
    jwtToken: 'jwt-token',
    email: 'op@example.com',
    role: 'TenantAdmin',
  };
}

interface Mocks {
  dynamoDBClient: any;
  identityClient: any;
}

function buildService(): { service: StudentAccountsService; mocks: Mocks } {
  const dynamoDBClient: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-finance-basic',
    getItem: jest.fn(),
    updateItem: jest.fn().mockResolvedValue({}),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const identityClient: any = { getTenantTimezone: jest.fn().mockResolvedValue(null) };
  const service = new StudentAccountsService(dynamoDBClient, identityClient);
  return { service, mocks: { dynamoDBClient, identityClient } };
}

describe('StudentAccountsService.setOpeningBalance — PD.1.4', () => {
  describe('first-time set', () => {
    it('writes opening_balance ledger entry + updates account + writes its audit row in the same transaction (the demo path)', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())                                  // ACCOUNT#... lookup
        .mockResolvedValueOnce(makeAccount({ balance: 0 }));                  // canonical row

      const result = await service.setOpeningBalance(
        SCHOOL_ID,
        ACCOUNT_ID,
        5000,
        '2026-04-12',
        'BS 2082 carry-forward',
        makeCtx(),
      );

      // One TransactWriteItems call
      expect(mocks.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
      const items = mocks.dynamoDBClient.transactWrite.mock.calls[0][1];
      // 1 ledger Put + 1 account Update + 1 audit Put
      expect(items).toHaveLength(3);
      expect(items[0].Put.Item.entryType).toBe('opening_balance');
      expect(items[0].Put.Item.debit).toBe(5000);
      expect(items[0].Put.Item.credit).toBe(0);
      expect(items[0].Put.Item.balance).toBe(5000); // 0 starting + 5000 debit

      // Account Update sets balance + 3 opening-balance fields + version bump
      const upd = items[1].Update;
      expect(upd.ExpressionAttributeValues[':newBalance']).toBe(5000);
      expect(upd.ExpressionAttributeValues[':ob']).toBe(5000);
      expect(upd.ExpressionAttributeValues[':obAsOf']).toBe('2026-04-12');
      expect(upd.ExpressionAttributeValues[':obNote']).toBe('BS 2082 carry-forward');
      expect(upd.ConditionExpression).toBe(
        '#v = :currentVersion AND (attribute_not_exists(openingBalanceSettled) OR openingBalanceSettled <= :ob)',
      );
      expect(upd.ExpressionAttributeValues[':currentVersion']).toBe(1);

      expect(items[2].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
      expect(items[2].Put.Item).toMatchObject({
        entityType: 'FINANCE_AUDIT',
        action: 'opening_balance.set',
        subjectType: 'BILLING_ACCOUNT',
        subjectId: ACCOUNT_ID,
        schoolId: SCHOOL_ID,
        studentId: STUDENT_ID,
        reason: 'BS 2082 carry-forward',
        amount: 5000,
        refs: { ledgerEntryIds: [items[0].Put.Item.entryId] },
        before: { openingBalance: null },
        after: { openingBalance: 5000, asOf: '2026-04-12' },
      });
      expect(items[2].Put.Item.entityKey.startsWith(`AUDIT#FIN#BILLING_ACCOUNT#${ACCOUNT_ID}#`)).toBe(true);

      // Returned shape
      expect(result.isRevision).toBe(false);
      expect(result.ledgerEntryId).toMatch(/^[0-9a-f-]{36}$/);
      expect(result.account.openingBalance).toBe(5000);
      expect(result.account.openingBalanceAsOf).toBe('2026-04-12');
      expect(result.account.openingBalanceNote).toBe('BS 2082 carry-forward');
      expect(result.account.balance).toBe(5000);
      expect(result.account.version).toBe(2);
    });

    it('balance += openingBalance on account with non-zero prior balance from existing invoices (confirmed, FIN-6.3)', async () => {
      const { service, mocks } = buildService();
      // Account already has 2000 outstanding from a prior invoice
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({ balance: 2000, version: 3 }));
      mocks.dynamoDBClient.query.mockResolvedValueOnce({ items: [{ entryType: 'invoice' }], hasMore: false });

      const result = await service.setOpeningBalance(
        SCHOOL_ID,
        ACCOUNT_ID,
        5000,
        '2026-04-12',
        'Checked: none of the 2082 dues are invoiced',
        makeCtx(),
        { confirmExistingHistory: true },
      );

      const upd = mocks.dynamoDBClient.transactWrite.mock.calls[0][1][1].Update;
      // 2000 prior + 5000 opening = 7000
      expect(upd.ExpressionAttributeValues[':newBalance']).toBe(7000);
      expect(result.account.balance).toBe(7000);
    });

    it('note omitted ⇒ openingBalanceNote NOT included in account Update', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount());

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', undefined, makeCtx());

      const upd = mocks.dynamoDBClient.transactWrite.mock.calls[0][1][1].Update;
      expect(upd.UpdateExpression).not.toMatch(/openingBalanceNote/);
      expect(upd.ExpressionAttributeValues[':obNote']).toBeUndefined();
    });
  });

  describe('revision', () => {
    it('new amount > old ⇒ adjustment ledger entry with positive debit, balance += delta', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({
          balance: 5000,
          openingBalance: 5000,
          openingBalanceAsOf: '2026-04-12',
          openingBalanceNote: 'original',
          version: 2,
        }));

      const result = await service.setOpeningBalance(
        SCHOOL_ID,
        ACCOUNT_ID,
        6500, // up 1500
        '2026-04-15',
        'revised upward',
        makeCtx(),
      );

      const items = mocks.dynamoDBClient.transactWrite.mock.calls[0][1];
      expect(items[0].Put.Item.entryType).toBe('adjustment');
      expect(items[0].Put.Item.debit).toBe(1500);
      expect(items[0].Put.Item.credit).toBe(0);
      expect(items[0].Put.Item.description).toMatch(/Opening balance revision: 5000 to 6500/);

      const upd = items[1].Update;
      expect(upd.ExpressionAttributeValues[':newBalance']).toBe(6500); // 5000 + 1500
      expect(upd.ExpressionAttributeValues[':ob']).toBe(6500);

      expect(items[2].Put.Item).toMatchObject({
        action: 'opening_balance.revised',
        reason: 'revised upward',
        amount: 1500,
        before: { openingBalance: 5000 },
        after: { openingBalance: 6500, asOf: '2026-04-15' },
      });
      expect(result.isRevision).toBe(true);
    });

    it('new amount < old ⇒ adjustment with a negative debit, balance -= |delta|, totalPaid and lastPaymentDate untouched (FIN-6.2)', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({
          balance: 5000,
          totalPaid: 700,
          lastPaymentDate: '2026-04-01',
          openingBalance: 5000,
          openingBalanceAsOf: '2026-04-12',
          version: 2,
        }));

      const result = await service.setOpeningBalance(
        SCHOOL_ID,
        ACCOUNT_ID,
        3000, // down 2000
        '2026-04-15',
        undefined,
        makeCtx(),
      );

      const items = mocks.dynamoDBClient.transactWrite.mock.calls[0][1];
      expect(items[0].Put.Item.entryType).toBe('adjustment');
      expect(items[0].Put.Item.debit).toBe(-2000);
      expect(items[0].Put.Item.credit).toBe(0);

      const upd = items[1].Update;
      expect(upd.ExpressionAttributeValues[':newBalance']).toBe(3000); // 5000 − 2000
      expect(upd.ExpressionAttributeValues[':newTotalPaid']).toBe(700);
      expect(upd.UpdateExpression).not.toContain('lastPaymentDate');
      expect(upd.ExpressionAttributeValues).not.toHaveProperty(':payDate');
      expect(result.account.balance).toBe(3000);
      expect(result.account.openingBalance).toBe(3000);
    });

    it('a revision delta is exact to the paisa: 100.30 → 50.10 stores a debit of exactly -50.2', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({
          balance: 100.3,
          openingBalance: 100.3,
          openingBalanceAsOf: '2026-04-12',
          version: 2,
        }));

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 50.1, '2026-04-15', undefined, makeCtx());

      const items = mocks.dynamoDBClient.transactWrite.mock.calls[0][1];
      expect(items[0].Put.Item.debit).toBe(-50.2);
      expect(items[0].Put.Item.credit).toBe(0);
      expect(items[1].Update.ExpressionAttributeValues[':newBalance']).toBe(50.1);
      expect(items[2].Put.Item.amount).toBe(-50.2);
    });

    it('revision down to 0 ⇒ allowed; the full amount as a negative debit; openingBalance becomes 0 (not undefined)', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({
          balance: 5000,
          openingBalance: 5000,
          openingBalanceAsOf: '2026-04-12',
          version: 2,
        }));

      const result = await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 0, '2026-04-15', undefined, makeCtx());

      const items = mocks.dynamoDBClient.transactWrite.mock.calls[0][1];
      expect(items[0].Put.Item.debit).toBe(-5000);
      expect(items[0].Put.Item.credit).toBe(0);
      expect(result.account.openingBalance).toBe(0);
      expect(result.account.balance).toBe(0);
    });

    it('revision with same amount ⇒ idempotent no-op for amount; single UpdateItem; no ledger; no audit; NO version bump', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({
          balance: 5000,
          openingBalance: 5000,
          openingBalanceAsOf: '2026-04-12',
          openingBalanceNote: 'original',
          version: 3,
        }));

      const result = await service.setOpeningBalance(
        SCHOOL_ID,
        ACCOUNT_ID,
        5000, // same amount
        '2026-04-15', // different asOf
        'updated note',
        makeCtx(),
      );

      // NO TransactWriteItems
      expect(mocks.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
      // YES single UpdateItem (asOf + note + updatedAt only)
      expect(mocks.dynamoDBClient.updateItem).toHaveBeenCalledTimes(1);
      const updateArgs = mocks.dynamoDBClient.updateItem.mock.calls[0];
      expect(updateArgs[3]).toMatch(/SET openingBalanceAsOf = :asOf/);
      expect(updateArgs[3]).toMatch(/openingBalanceNote = :note/);
      // NO version bump
      expect(updateArgs[3]).not.toMatch(/#v = #v \+ :one/);

      expect(result.ledgerEntryId).toBeNull();
      expect(result.isRevision).toBe(true);
      expect(result.account.openingBalance).toBe(5000); // unchanged
      expect(result.account.openingBalanceAsOf).toBe('2026-04-15'); // updated
      expect(result.account.openingBalanceNote).toBe('updated note');
    });

    it('a date-only edit re-dates the newest previous-balance ledger entry (#831)', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({ balance: 5000, openingBalance: 5000, openingBalanceAsOf: '2026-04-12' }));
      mocks.dynamoDBClient.query.mockResolvedValueOnce({
        items: [
          { entityKey: 'LEDGER#old', createdAt: '2026-04-01T00:00:00Z' },
          { entityKey: 'LEDGER#new', createdAt: '2026-04-20T00:00:00Z' },
        ],
        hasMore: false,
      });

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-15', undefined, makeCtx());

      expect(mocks.dynamoDBClient.updateItem).toHaveBeenCalledTimes(2);
      const [, , key, expr, values] = mocks.dynamoDBClient.updateItem.mock.calls[1];
      expect(key).toBe('LEDGER#new');
      expect(expr).toBe('SET effectiveDate = :asOf');
      expect(values).toEqual({ ':asOf': '2026-04-15' });
    });

    it('a note-only edit leaves the ledger alone', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({ balance: 5000, openingBalance: 5000, openingBalanceAsOf: '2026-04-12' }));

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', 'n', makeCtx());

      expect(mocks.dynamoDBClient.updateItem).toHaveBeenCalledTimes(1);
      expect(mocks.dynamoDBClient.query).not.toHaveBeenCalled();
    });

    it('a revision\'s account update carries the settled <= new amount condition (#831)', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({ balance: 5000, openingBalance: 5000, openingBalanceAsOf: '2026-04-12' }));

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 6000, '2026-04-12', undefined, makeCtx());

      const items = mocks.dynamoDBClient.transactWrite.mock.calls[0][1];
      const update = items[items.length - 2].Update ?? items.find((i: any) => i.Update).Update;
      expect(update.ConditionExpression).toContain('openingBalanceSettled <= :ob');
    });

    it('no-op revision with note cleared ⇒ REMOVE openingBalanceNote in UpdateExpression', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({
          openingBalance: 5000,
          openingBalanceAsOf: '2026-04-12',
          openingBalanceNote: 'original note to clear',
        }));

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-15', undefined, makeCtx());

      const updateExpr = mocks.dynamoDBClient.updateItem.mock.calls[0][3];
      expect(updateExpr).toMatch(/REMOVE openingBalanceNote/);
    });

    it('revision with note cleared (delta ≠ 0) ⇒ REMOVE openingBalanceNote on the account Update', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({
          balance: 5000,
          openingBalance: 5000,
          openingBalanceAsOf: '2026-04-12',
          openingBalanceNote: 'original',
          version: 2,
        }));

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 6500, '2026-04-15', undefined, makeCtx());

      const upd = mocks.dynamoDBClient.transactWrite.mock.calls[0][1][1].Update;
      expect(upd.UpdateExpression).toMatch(/REMOVE openingBalanceNote/);
    });
  });

  describe('validation', () => {
    it('negative amount ⇒ BadRequestException with OPENING_BALANCE_NEGATIVE code', async () => {
      const { service, mocks } = buildService();
      // Should reject BEFORE any DDB call
      await expect(
        service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, -1, '2026-04-12', undefined, makeCtx()),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, -1, '2026-04-12', undefined, makeCtx()),
      ).rejects.toMatchObject({ response: { code: 'OPENING_BALANCE_NEGATIVE' } });

      expect(mocks.dynamoDBClient.getItem).not.toHaveBeenCalled();
    });

    it('malformed asOf string ⇒ BadRequestException with OPENING_BALANCE_ASOF_FORMAT code', async () => {
      const { service } = buildService();
      await expect(
        service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, 'yesterday', undefined, makeCtx()),
      ).rejects.toMatchObject({ response: { code: 'OPENING_BALANCE_ASOF_FORMAT' } });
    });

    it('future asOf date ⇒ BadRequestException with OPENING_BALANCE_ASOF_FUTURE code', async () => {
      const { service } = buildService();
      const future = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
      await expect(
        service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, future, undefined, makeCtx()),
      ).rejects.toMatchObject({ response: { code: 'OPENING_BALANCE_ASOF_FUTURE' } });
    });

    it('note > 500 chars ⇒ BadRequestException with OPENING_BALANCE_NOTE_TOO_LONG code', async () => {
      const { service } = buildService();
      await expect(
        service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', 'x'.repeat(501), makeCtx()),
      ).rejects.toMatchObject({ response: { code: 'OPENING_BALANCE_NOTE_TOO_LONG' } });
    });

    it('account not found via lookup ⇒ NotFoundException with BILLING_ACCOUNT_NOT_FOUND code', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem.mockResolvedValueOnce(undefined); // no lookup

      await expect(
        service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', undefined, makeCtx()),
      ).rejects.toMatchObject({ response: { code: 'BILLING_ACCOUNT_NOT_FOUND' } });
    });

    it('canonical row missing despite lookup hit ⇒ NotFoundException with BILLING_ACCOUNT_CANONICAL_MISSING code', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(undefined); // canonical gone

      await expect(
        service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', undefined, makeCtx()),
      ).rejects.toMatchObject({ response: { code: 'BILLING_ACCOUNT_CANONICAL_MISSING' } });
    });

    // Phase D P1.1 regression — cross-school write bypass.
    //
    // Pre-fix: an operator with billing:manage permission on school A
    // could pass an accountId from school B (same tenant) via the
    // /finance/schools/A/student-accounts/<B-account-id>/opening-balance
    // URL and silently mutate B's opening balance. The ACCOUNT#<id>
    // mirror row is tenant-scoped (not school-scoped) so the lookup
    // would resolve successfully, and the service NEVER compared
    // `lookup.schoolId` against the URL's `schoolId`. The
    // @RequirePermission guard only authorized against the URL — not
    // against the resolved row.
    //
    // Post-fix: the service throws BILLING_ACCOUNT_NOT_FOUND (404, NOT
    // 403 — UUIDs aren't enumerable across schools by design) BEFORE
    // any DDB write or audit event.
    it('P1.1: cross-school write bypass ⇒ 404 BILLING_ACCOUNT_NOT_FOUND; zero DDB writes; zero audit events', async () => {
      const { service, mocks } = buildService();
      const OTHER_SCHOOL_ID = '99999999-9999-4999-8999-999999999999';
      // Lookup row says the account belongs to OTHER_SCHOOL_ID, but
      // the operator's URL passed SCHOOL_ID (same tenant).
      mocks.dynamoDBClient.getItem.mockResolvedValueOnce({
        ...makeLookup(),
        schoolId: OTHER_SCHOOL_ID,
      });

      try {
        await service.setOpeningBalance(
          SCHOOL_ID,   // URL school (where the operator has permission)
          ACCOUNT_ID,  // accountId from OTHER_SCHOOL_ID — attacker-supplied
          5000,
          '2026-04-12',
          undefined,
          makeCtx(),
        );
        fail('expected BILLING_ACCOUNT_NOT_FOUND');
      } catch (err: any) {
        expect(err).toBeInstanceOf(NotFoundException);
        expect(err.response.code).toBe('BILLING_ACCOUNT_NOT_FOUND');
        // 404 message must NOT leak the actual school the account
        // belongs to (defense against confirming existence in another
        // school).
        expect(err.response.message).not.toContain(OTHER_SCHOOL_ID);
      }

      // Zero side effects: no canonical GetItem (we bailed at the
      // lookup-schoolId check), no transactWrite (so no audit row).
      expect(mocks.dynamoDBClient.getItem).toHaveBeenCalledTimes(1);
      expect(mocks.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
      expect(mocks.dynamoDBClient.updateItem).not.toHaveBeenCalled();
    });

    it('P1.1: canonical schoolId mismatch (mirror points to A, canonical claims B) ⇒ 404 + WARN log; no write', async () => {
      const { service, mocks } = buildService();
      // Mirror says school A; canonical claims school B (DDB
      // consistency bug or hand-mutated data). Defense-in-depth:
      // even if the mirror check were somehow bypassed, the canonical
      // check catches the divergence.
      const OTHER_SCHOOL_ID = '99999999-9999-4999-8999-999999999999';
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup()) // mirror.schoolId = SCHOOL_ID
        .mockResolvedValueOnce(makeAccount({ schoolId: OTHER_SCHOOL_ID })); // canonical.schoolId = OTHER

      try {
        await service.setOpeningBalance(
          SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', undefined, makeCtx(),
        );
        fail('expected BILLING_ACCOUNT_NOT_FOUND');
      } catch (err: any) {
        expect(err.response.code).toBe('BILLING_ACCOUNT_NOT_FOUND');
      }

      expect(mocks.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });
  });

  describe('concurrency', () => {
    it('TransactionCanceledException ⇒ 409 ConflictException with CONCURRENT_UPDATE code (PD.1.4 race contract)', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount());

      const error = new Error('cancelled');
      (error as any).name = 'TransactionCanceledException';
      mocks.dynamoDBClient.transactWrite.mockRejectedValueOnce(error);

      try {
        await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', undefined, makeCtx());
        fail('expected ConflictException');
      } catch (err: any) {
        expect(err).toBeInstanceOf(ConflictException);
        expect(err.response).toEqual(
          expect.objectContaining({ code: 'CONCURRENT_UPDATE' }),
        );
      }
    });

    it('ConditionalCheckFailedException ⇒ same 409 path', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount());

      const error = new Error('condition failed');
      (error as any).name = 'ConditionalCheckFailedException';
      mocks.dynamoDBClient.transactWrite.mockRejectedValueOnce(error);

      await expect(
        service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', undefined, makeCtx()),
      ).rejects.toThrow(ConflictException);
    });
  });
});

describe('StudentAccountsService.setOpeningBalance — FIN-6.1 revision floor', () => {
  it('a revision below what was collected ⇒ 409 OPENING_BALANCE_BELOW_SETTLED; nothing written', async () => {
    const { service, mocks } = buildService();
    mocks.dynamoDBClient.getItem
      .mockResolvedValueOnce(makeLookup())
      .mockResolvedValueOnce(makeAccount({
        balance: 500,
        totalPaid: 1500,
        openingBalance: 2000,
        openingBalanceSettled: 1500,
        openingBalanceAsOf: '2026-04-12',
        version: 3,
      }));

    await expect(
      service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 1000, '2026-04-12', undefined, makeCtx()),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'OPENING_BALANCE_BELOW_SETTLED', params: { requested: 1000, settled: 1500 } },
    });
    expect(mocks.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    expect(mocks.dynamoDBClient.updateItem).not.toHaveBeenCalled();
  });

  it('a revision down to exactly what was collected is allowed', async () => {
    const { service, mocks } = buildService();
    mocks.dynamoDBClient.getItem
      .mockResolvedValueOnce(makeLookup())
      .mockResolvedValueOnce(makeAccount({
        balance: 500,
        totalPaid: 1500,
        openingBalance: 2000,
        openingBalanceSettled: 1500,
        openingBalanceAsOf: '2026-04-12',
        version: 3,
      }));

    await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 1500, '2026-04-12', undefined, makeCtx());
    expect(mocks.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });

  it('the account Update is conditional on settled ≤ the new amount (a concurrent settlement cannot slip in)', async () => {
    const { service, mocks } = buildService();
    mocks.dynamoDBClient.getItem
      .mockResolvedValueOnce(makeLookup())
      .mockResolvedValueOnce(makeAccount({ balance: 2000, openingBalance: 2000, openingBalanceAsOf: '2026-04-12', version: 2 }));

    await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 1800, '2026-04-12', undefined, makeCtx());
    const items = mocks.dynamoDBClient.transactWrite.mock.calls[0][1];
    const upd = items.find((i: any) => i.Update && i.Update.Key.entityKey.startsWith('BILLING_ACCOUNT#')).Update;
    expect(upd.ConditionExpression).toContain('#v = :currentVersion');
    expect(upd.ConditionExpression).toContain('openingBalanceSettled <= :ob');
    expect(upd.ExpressionAttributeValues[':ob']).toBe(1800);
  });

  describe('FIN-6.2 a downward revision is a concession (APPROVER_REQUIRED)', () => {
    const accountant = (): RequestContext => ({ ...makeCtx(), role: 'Accountant' });
    const revisable = (mocks: Mocks) =>
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({ balance: 5000, openingBalance: 5000, openingBalanceAsOf: '2026-04-12', version: 2 }));

    it.each([['Accountant'], ['VicePrincipal']])('a %s lowering the previous balance ⇒ 403 APPROVER_REQUIRED; nothing written', async (role) => {
      const { service, mocks } = buildService();
      revisable(mocks);
      mocks.identityClient.getSchoolRoles = jest.fn().mockResolvedValue([role]);

      const err = await service
        .setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 3000, '2026-04-12', 'corrected', { ...makeCtx(), role })
        .catch((e) => e);

      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.getResponse()).toMatchObject({ code: 'APPROVER_REQUIRED', params: { action: 'opening_balance_reduction' } });
      expect(mocks.identityClient.getSchoolRoles).toHaveBeenCalledWith(USER_ID, SCHOOL_ID, expect.anything());
      expect(mocks.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });

    it('a Principal at the school may lower it', async () => {
      const { service, mocks } = buildService();
      revisable(mocks);
      mocks.identityClient.getSchoolRoles = jest.fn().mockResolvedValue(['Principal']);

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 3000, '2026-04-12', 'corrected', accountant());

      expect(mocks.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    });

    it('raising it, a first set, or a same-amount edit needs no approver', async () => {
      for (const amount of [6000, 5000]) {
        const { service, mocks } = buildService();
        revisable(mocks);
        mocks.identityClient.getSchoolRoles = jest.fn();
        await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, amount, '2026-04-12', undefined, accountant());
        expect(mocks.identityClient.getSchoolRoles).not.toHaveBeenCalled();
      }
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem.mockResolvedValueOnce(makeLookup()).mockResolvedValueOnce(makeAccount());
      mocks.identityClient.getSchoolRoles = jest.fn();
      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', undefined, accountant());
      expect(mocks.identityClient.getSchoolRoles).not.toHaveBeenCalled();
    });
  });

  describe('FIN-6.3 history guard (D-10)', () => {
    const withHistory = (mocks: Mocks, account: Partial<BillingAccountEntity> = {}) => {
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({ balance: 2000, totalPaid: 500, version: 3, ...account }));
      mocks.dynamoDBClient.query.mockResolvedValueOnce({ items: [{ entryType: 'payment' }], hasMore: false });
    };

    it('reads the account ledger for entries other than the previous balance and its revisions', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem.mockResolvedValueOnce(makeLookup()).mockResolvedValueOnce(makeAccount());

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', undefined, makeCtx());

      const [, tenantId, prefix, filter, values] = mocks.dynamoDBClient.query.mock.calls[0];
      expect(tenantId).toBe(TENANT_ID);
      expect(prefix).toBe(`LEDGER#${ACCOUNT_ID}#`);
      expect(filter).toBe('referenceId <> :opening');
      expect(values).toEqual({ ':opening': `OPENING#${ACCOUNT_ID}` });
      expect(mocks.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    });

    it('with history and no confirmation ⇒ 409 OPENING_BALANCE_HAS_HISTORY; nothing written', async () => {
      const { service, mocks } = buildService();
      withHistory(mocks);

      const err = await service
        .setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', 'a note', makeCtx())
        .catch((e) => e);

      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ code: 'OPENING_BALANCE_HAS_HISTORY' });
      expect(mocks.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });

    it('confirmed but without a note (or a blank one) ⇒ 400 OPENING_BALANCE_NOTE_REQUIRED', async () => {
      for (const note of [undefined, '   ']) {
        const { service, mocks } = buildService();
        withHistory(mocks);

        const err = await service
          .setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', note, makeCtx(), { confirmExistingHistory: true })
          .catch((e) => e);

        expect(err).toBeInstanceOf(BadRequestException);
        expect(err.getResponse()).toMatchObject({ code: 'OPENING_BALANCE_NOTE_REQUIRED' });
        expect(mocks.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
      }
    });

    it('confirmed with a note ⇒ posted, the note on the audit row', async () => {
      const { service, mocks } = buildService();
      withHistory(mocks);

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', 'Checked against invoices', makeCtx(), {
        confirmExistingHistory: true,
      });

      const items = mocks.dynamoDBClient.transactWrite.mock.calls[0][1];
      expect(items[2].Put.Item).toMatchObject({ action: 'opening_balance.set', reason: 'Checked against invoices' });
    });

    it('a revision on an account with history needs the same confirmation', async () => {
      const { service, mocks } = buildService();
      withHistory(mocks, { openingBalance: 3000, openingBalanceAsOf: '2026-04-12' });

      await expect(
        service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 4000, '2026-04-12', 'up', makeCtx()),
      ).rejects.toMatchObject({ response: { code: 'OPENING_BALANCE_HAS_HISTORY' } });
    });

    it('history on a later page of the ledger is still found', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem.mockResolvedValueOnce(makeLookup()).mockResolvedValueOnce(makeAccount());
      const cursor = Buffer.from(JSON.stringify({ tenantId: TENANT_ID, entityKey: 'LEDGER#x' })).toString('base64');
      mocks.dynamoDBClient.query
        .mockResolvedValueOnce({ items: [], hasMore: true, lastEvaluatedKey: cursor })
        .mockResolvedValueOnce({ items: [{ entryType: 'invoice' }], hasMore: false });

      await expect(
        service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', undefined, makeCtx()),
      ).rejects.toMatchObject({ response: { code: 'OPENING_BALANCE_HAS_HISTORY' } });
      expect(mocks.dynamoDBClient.query.mock.calls[1][7]).toEqual({ tenantId: TENANT_ID, entityKey: 'LEDGER#x' });
    });

    it('a same-amount edit of the date or note alone writes no money and is not guarded', async () => {
      const { service, mocks } = buildService();
      withHistory(mocks, { openingBalance: 3000, openingBalanceAsOf: '2026-04-12' });

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 3000, '2026-04-10', undefined, makeCtx());

      expect(mocks.dynamoDBClient.updateItem.mock.calls[0][3]).toMatch(/^SET openingBalanceAsOf = :asOf/);
      expect(mocks.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    });
  });

  describe('FIN-6.4 effectiveDate', () => {
    it('a first set carries asOf as the entry effectiveDate', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem.mockResolvedValueOnce(makeLookup()).mockResolvedValueOnce(makeAccount());

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 5000, '2026-04-12', undefined, makeCtx());

      const entry = mocks.dynamoDBClient.transactWrite.mock.calls[0][1][0].Put.Item;
      expect(entry.effectiveDate).toBe('2026-04-12');
      expect(entry.date).not.toBe('2026-04-12');
    });

    it('a revision carries the new asOf as its effectiveDate', async () => {
      const { service, mocks } = buildService();
      mocks.dynamoDBClient.getItem
        .mockResolvedValueOnce(makeLookup())
        .mockResolvedValueOnce(makeAccount({ balance: 5000, openingBalance: 5000, openingBalanceAsOf: '2026-04-12', version: 2 }));

      await service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 6000, '2026-04-10', undefined, makeCtx());

      expect(mocks.dynamoDBClient.transactWrite.mock.calls[0][1][0].Put.Item.effectiveDate).toBe('2026-04-10');
    });
  });
});


describe('StudentAccountsService.setOpeningBalance — the previous balance the page showed', () => {
  const save = async (stored: number | undefined, expectedAmount: number | null | undefined) => {
    const { service, mocks } = buildService();
    mocks.dynamoDBClient.getItem
      .mockResolvedValueOnce(makeLookup())
      .mockResolvedValueOnce(makeAccount(stored === undefined ? {} : { openingBalance: stored, openingBalanceAsOf: '2026-04-12', balance: stored }));
    const run = service.setOpeningBalance(SCHOOL_ID, ACCOUNT_ID, 7000, '2026-04-12', undefined, makeCtx(), { expectedAmount });
    return { run, mocks };
  };

  it.each<[number | undefined, number | null]>([[6000, 5000], [6000, null], [undefined, 5000]])(
    'refuses when %s is stored and the page showed %s, writing nothing',
    async (stored, expected) => {
      const { run, mocks } = await save(stored, expected);
      await expect(run).rejects.toMatchObject({ response: { code: 'OPENING_BALANCE_CHANGED', meta: { currentAmount: stored ?? null } } });
      expect(mocks.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
      expect(mocks.dynamoDBClient.updateItem).not.toHaveBeenCalled();
    },
  );

  it.each<[number | undefined, number | null | undefined]>([[6000, 6000], [undefined, null], [6000, undefined]])(
    'saves when %s is stored and the page showed %s',
    async (stored, expected) => {
      const { run, mocks } = await save(stored, expected);
      await run;
      expect(mocks.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    },
  );
});
