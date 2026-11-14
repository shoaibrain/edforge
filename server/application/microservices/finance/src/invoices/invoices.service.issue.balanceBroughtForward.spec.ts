/**
 * issue() — the balance brought forward.
 *
 * An issued invoice records what the student's account owed immediately
 * before its own debit, so the printed invoice can state one total. The
 * figure is a snapshot: it is never part of the invoice's totals and posts
 * nothing to the ledger.
 *
 * The ledger items come from the REAL builder and every transaction is
 * applied to in-memory rows under the conditions DynamoDB would enforce, so
 * the races these tests set up fail and retry the way they would in the table.
 */

import { Logger } from '@nestjs/common';
import { invoiceResponseSchema } from '@aibrains/shared-types';
import { InvoicesService } from './invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';

const TENANT = 'tenant-1';
const SCHOOL = '44444444-4444-4444-8444-444444444444';
const STUDENT = '11111111-1111-4111-8111-111111111111';
const KARTIK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MANGSIR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ACCOUNT_KEY = EntityKeyBuilder.billingAccount(SCHOOL, STUDENT);

const ctx = { tenantId: TENANT, userId: 'op-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

function draft(invoiceId: string, grandTotal: number, over: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT,
    entityKey: EntityKeyBuilder.invoice(SCHOOL, invoiceId),
    entityType: 'INVOICE',
    invoiceId,
    invoiceNumber: `INV-${invoiceId.slice(0, 4).toUpperCase()}`,
    studentAccountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    studentId: STUDENT,
    studentName: 'Abishek Thakur',
    schoolId: SCHOOL,
    schoolName: 'Test School',
    academicYear: '2083',
    lineItems: [],
    subtotal: grandTotal,
    taxTotal: 0,
    discountTotal: 0,
    grandTotal,
    amountPaid: 0,
    amountDue: grandTotal,
    currency: 'NPR',
    dueDate: '2026-11-30',
    issuedDate: '2026-11-11',
    status: 'draft',
    statusHistory: [],
    createdAt: '2026-11-11T00:00:00Z',
    updatedAt: '2026-11-11T00:00:00Z',
    version: 1,
    ...over,
  };
}

class Cancelled extends Error {
  name = 'TransactionCanceledException';
  constructor(public CancellationReasons: { Code: string }[]) {
    super('Transaction cancelled');
  }
}

/** 22,550 owed from before; Kartik's 4,100 and Mangsir's 4,100 are drafts. */
function world(balance: number | null = 22550, timeZone: string | null = null) {
  const rows = new Map<string, any>();
  const ledger: any[] = [];
  rows.set(EntityKeyBuilder.invoice(SCHOOL, KARTIK), draft(KARTIK, 4100));
  rows.set(EntityKeyBuilder.invoice(SCHOOL, MANGSIR), draft(MANGSIR, 4100));
  if (balance !== null) {
    rows.set(ACCOUNT_KEY, {
      tenantId: TENANT,
      entityKey: ACCOUNT_KEY,
      entityType: 'BILLING_ACCOUNT',
      accountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      schoolId: SCHOOL,
      studentId: STUDENT,
      balance,
      totalPaid: 0,
      version: 1,
    });
  }

  const transactions: any[][] = [];
  /** Commits a transaction the way DynamoDB would: all conditions, then all writes. */
  const commit = (items: any[]) => {
    const reasons = items.map(item => {
      if (item.Put) return { Code: 'None' };
      const row = rows.get(item.Update.Key.entityKey);
      const v = item.Update.ExpressionAttributeValues;
      const versionOk = row.version === v[':currentVersion'];
      const statusOk = !(':draft' in v) || row.status === v[':draft'];
      return { Code: versionOk && statusOk ? 'None' : 'ConditionalCheckFailed' };
    });
    if (reasons.some(r => r.Code !== 'None')) throw new Cancelled(reasons);

    transactions.push(items);
    for (const item of items) {
      if (item.Put) {
        if (item.Put.Item.entityType === 'LEDGER_ENTRY') ledger.push(item.Put.Item);
        else rows.set(item.Put.Item.entityKey, { ...item.Put.Item });
        continue;
      }
      const row = rows.get(item.Update.Key.entityKey);
      const v = item.Update.ExpressionAttributeValues;
      if (row.entityType === 'INVOICE') {
        row.status = v[':issued'];
        row.postedDate = v[':postedDate'];
        if (':broughtForward' in v) {
          row.balanceBroughtForward = v[':broughtForward'];
          row.balanceBroughtForwardAsOf = v[':now'];
        }
      } else {
        row.balance = v[':newBalance'];
      }
      row.version += 1;
    }
  };

  const dynamoDBClient: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('t'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      const row = rows.get(key);
      return row ? { ...row } : null;
    }),
    transactWrite: jest.fn(async (_c: unknown, items: any[]) => commit(items)),
  };
  const service = new InvoicesService(
    dynamoDBClient,
    { publishInvoiceStatusChanged: jest.fn().mockResolvedValue(undefined) } as any,
    { getSchoolName: jest.fn().mockResolvedValue(null) } as any,
    {} as any,
    {} as any,
    {} as any,
    new StudentAccountsService(dynamoDBClient, { getTenantTimezone: jest.fn().mockResolvedValue(timeZone) } as any),
    {} as any,
  );
  return {
    service,
    dynamoDBClient,
    rows,
    ledger,
    transactions,
    account: () => rows.get(ACCOUNT_KEY),
    invoice: (id: string) => rows.get(EntityKeyBuilder.invoice(SCHOOL, id)),
    /** A payment landing between this issue's read and its write. */
    paymentLandsOnce: (amount: number) => {
      dynamoDBClient.transactWrite.mockImplementationOnce(async (_c: unknown, items: any[]) => {
        const acct = rows.get(ACCOUNT_KEY);
        acct.balance -= amount;
        acct.version += 1;
        commit(items);
      });
    },
  };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('issue() records the balance brought forward', () => {
  it('is what the account owed before this invoice, and the response carries it', async () => {
    const w = world();

    const dto = await w.service.issue(SCHOOL, KARTIK, ctx);

    expect(w.invoice(KARTIK)).toMatchObject({ status: 'issued', balanceBroughtForward: 22550 });
    expect(dto).toMatchObject({ status: 'issued', balanceBroughtForward: 22550, grandTotal: 4100, amountDue: 4100 });
    expect(dto.balanceBroughtForwardAsOf).toBe(w.invoice(KARTIK).balanceBroughtForwardAsOf);
    expect(() => invoiceResponseSchema.parse(dto)).not.toThrow();
  });

  it('posts nothing to the ledger for it: one debit, of this invoice only', async () => {
    const w = world();

    await w.service.issue(SCHOOL, KARTIK, ctx);

    expect(w.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    expect(w.transactions[0]).toHaveLength(4);
    expect(w.ledger.map(e => [e.entryType, e.referenceId, e.debit, e.credit])).toEqual([
      ['invoice', KARTIK, 4100, 0],
    ]);
    expect(w.account().balance).toBe(26650);
  });

  it('the next invoice carries the first one forward', async () => {
    const w = world();

    await w.service.issue(SCHOOL, KARTIK, ctx);
    await w.service.issue(SCHOOL, MANGSIR, ctx);

    expect(w.invoice(MANGSIR).balanceBroughtForward).toBe(26650);
    expect(w.account().balance).toBe(30750);
  });

  it.each([
    ['nothing is owed', 0],
    ['the account is in credit', -500],
  ])('is left off when %s', async (_label, balance) => {
    const w = world(balance);

    const dto = await w.service.issue(SCHOOL, KARTIK, ctx);

    expect(w.invoice(KARTIK)).not.toHaveProperty('balanceBroughtForward');
    expect(dto).not.toHaveProperty('balanceBroughtForward');
    expect(dto).not.toHaveProperty('balanceBroughtForwardAsOf');
    const update = w.transactions[0][0].Update;
    expect(update.UpdateExpression).not.toContain('balanceBroughtForward');
    expect(update.ExpressionAttributeValues).not.toHaveProperty(':broughtForward');
  });

  it('is left off when the operator turned it off for this invoice', async () => {
    const w = world();
    w.invoice(KARTIK).includeBalanceBroughtForward = false;

    const dto = await w.service.issue(SCHOOL, KARTIK, ctx);

    expect(dto).not.toHaveProperty('balanceBroughtForward');
    expect(w.account().balance).toBe(26650);
  });

  it('a student with no billing account gets one, and the invoice posts its debit (FIN-2.15, F-15)', async () => {
    const w = world(null);

    const dto = await w.service.issue(SCHOOL, KARTIK, ctx);

    expect(dto.status).toBe('issued');
    expect(dto).not.toHaveProperty('balanceBroughtForward');
    // The issue transaction carries the invoice flip, the ledger debit and the account update.
    expect(w.transactions.at(-1)).toHaveLength(4);
    expect(w.ledger).toEqual([expect.objectContaining({ entryType: 'invoice', debit: 4100, credit: 0 })]);
  });

  it('reads the account with a consistent read', async () => {
    const w = world();
    await w.service.issue(SCHOOL, KARTIK, ctx);
    const accountRead = w.dynamoDBClient.getItem.mock.calls.find((c: unknown[]) => c[2] === ACCOUNT_KEY);
    expect(accountRead?.[3]).toEqual({ consistentRead: true });
  });

  it('rounds to the paisa', async () => {
    const w = world(22550.004999);

    await w.service.issue(SCHOOL, KARTIK, ctx);

    expect(w.invoice(KARTIK).balanceBroughtForward).toBe(22550);
  });
});

describe('issue() when the account moves between the read and the write', () => {
  it('reads the account again and records the balance as it then stands', async () => {
    const w = world();
    w.paymentLandsOnce(2550);

    const dto = await w.service.issue(SCHOOL, KARTIK, ctx);

    expect(w.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(2);
    expect(dto.balanceBroughtForward).toBe(20000);
    expect(w.account().balance).toBe(24100);
    expect(w.ledger).toHaveLength(1);
  });

  it('does not retry when the invoice itself is no longer a draft', async () => {
    const w = world();
    w.dynamoDBClient.transactWrite.mockImplementationOnce(async (_c: unknown, items: any[]) => {
      w.invoice(KARTIK).status = 'cancelled';
      throw new Cancelled(items.map((_, i) => ({ Code: i === 0 ? 'ConditionalCheckFailed' : 'None' })));
    });

    await expect(w.service.issue(SCHOOL, KARTIK, ctx)).rejects.toMatchObject({
      name: 'TransactionCanceledException',
    });
    expect(w.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
    expect(w.ledger).toHaveLength(0);
  });

  it('gives up after five attempts and leaves the invoice a draft', async () => {
    const w = world();
    w.dynamoDBClient.transactWrite.mockImplementation(async (_c: unknown, items: any[]) => {
      throw new Cancelled(items.map((_, i) => ({ Code: i === 2 ? 'ConditionalCheckFailed' : 'None' })));
    });

    await expect(w.service.issue(SCHOOL, KARTIK, ctx)).rejects.toMatchObject({
      name: 'TransactionCanceledException',
    });
    expect(w.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(5);
    expect(w.invoice(KARTIK).status).toBe('draft');
  });

  it('errors that are not a cancelled transaction are not retried', async () => {
    const w = world();
    w.dynamoDBClient.transactWrite.mockRejectedValueOnce(new Error('throttled'));

    await expect(w.service.issue(SCHOOL, KARTIK, ctx)).rejects.toThrow('throttled');
    expect(w.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });
});

describe('bulkIssue() with two drafts for one student', () => {
  it('issues both; each states what was owed before it', async () => {
    const w = world();

    const result = await w.service.bulkIssue(SCHOOL, [KARTIK, MANGSIR], ctx);

    expect(result).toEqual({ issued: 2, failed: 0, errors: [] });
    const [first, second] = [w.invoice(KARTIK), w.invoice(MANGSIR)].sort(
      (a, b) => a.balanceBroughtForward - b.balanceBroughtForward,
    );
    expect(first.balanceBroughtForward).toBe(22550);
    expect(second.balanceBroughtForward).toBe(26650);
    expect(w.account().balance).toBe(30750);
    expect(w.ledger).toHaveLength(2);
  });
});

describe('issue() never posts a negative invoice (FIN-2.2)', () => {
  it('a draft whose total is negative is refused before any write', async () => {
    const w = world();
    const inv = w.invoice(KARTIK);
    inv.grandTotal = -500;
    inv.lineItems = [{ id: 'neg', description: 'Bad line', total: -500 }];

    await expect(w.service.issue(SCHOOL, KARTIK, ctx)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'INVOICE_TOTAL_NEGATIVE' }),
    });
    expect(w.transactions).toHaveLength(0);
    expect(w.ledger).toHaveLength(0);
  });
});

describe('FIN-8.14: issuing records the school day of issue', () => {
  // 18:20Z on 13 Nov is 00:05 on 14 Nov in Kathmandu.
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-11-13T18:20:00Z'), doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
  });
  afterEach(() => jest.useRealTimers());

  it('sets postedDate to the ledger debit day and keeps the draft billing date', async () => {
    const w = world(22550, 'Asia/Kathmandu');

    const dto = await w.service.issue(SCHOOL, KARTIK, ctx);

    expect(w.ledger[0].date).toBe('2026-11-14');
    expect(w.invoice(KARTIK)).toMatchObject({ postedDate: '2026-11-14', issuedDate: '2026-11-11' });
    expect(dto.issuedDate).toBe('2026-11-11');
  });

  it('falls back to the UTC day with no tenant timezone', async () => {
    const w = world(22550, null);

    await w.service.issue(SCHOOL, KARTIK, ctx);

    expect(w.invoice(KARTIK).postedDate).toBe('2026-11-13');
  });
});
