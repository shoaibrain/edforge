/**
 * FIN-6.5 — the effectiveDate backfill: which rows it fills, with what, and
 * that a dry run writes nothing. Run via: `npm run test:scripts`
 */

import { QueryCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  applyOne,
  buildTransaction,
  buildUpdate,
  planBackfill,
  readRows,
  run,
  toCsv,
  type OpeningRow,
} from './finance-backfill-opening-effective-date';
import { parseArgs } from './finance-backfill-billing-period-key';
import { isOpeningEntry, needsEffectiveDate } from '../../server/lib/finance-reconciliation/predicates';

const T = 'tenant-1';
const ACC = 'acc-1';

const account = (over: Partial<OpeningRow> = {}): OpeningRow => ({
  tenantId: T,
  entityKey: 'BILLING_ACCOUNT#school-1#stu-1',
  entityType: 'BILLING_ACCOUNT',
  accountId: ACC,
  openingBalanceAsOf: '2026-04-12',
  ...over,
});

const ledger = (entryId: string, over: Partial<OpeningRow> = {}): OpeningRow => ({
  tenantId: T,
  entityKey: `LEDGER#${ACC}#${entryId}`,
  entityType: 'LEDGER_ENTRY',
  entryId,
  studentAccountId: ACC,
  entryType: 'opening_balance',
  referenceId: `OPENING#${ACC}`,
  ...over,
});

describe('which rows need a date', () => {
  it('the first set and its revisions are opening entries; invoice adjustments and payments are not', () => {
    expect(isOpeningEntry({ entryType: 'opening_balance' })).toBe(true);
    expect(isOpeningEntry({ entryType: 'adjustment', referenceId: `OPENING#${ACC}` })).toBe(true);
    expect(isOpeningEntry({ entryType: 'adjustment', referenceId: 'inv-1' })).toBe(false);
    expect(isOpeningEntry({ entryType: 'payment', referenceId: 'pay-1' })).toBe(false);
  });

  it('an opening entry with a date, or an empty one, is judged by the stored value', () => {
    expect(needsEffectiveDate({ entryType: 'opening_balance', effectiveDate: '2026-04-12' })).toBe(false);
    expect(needsEffectiveDate({ entryType: 'opening_balance', effectiveDate: '' })).toBe(true);
    expect(needsEffectiveDate({ entryType: 'opening_balance' })).toBe(true);
  });
});

describe('planBackfill', () => {
  it("copies the account's as-of date onto each undated opening entry of that account", () => {
    const plan = planBackfill([
      account(),
      ledger('e1'),
      ledger('e2', { entryType: 'adjustment' }),
      ledger('dated', { effectiveDate: '2026-03-01' }),
      ledger('inv', { entryType: 'invoice', referenceId: 'inv-1' }),
    ]);
    expect(plan.map((p) => [p.entryId, p.entryType, p.effectiveDate])).toEqual([
      ['e1', 'opening_balance', '2026-04-12'],
      ['e2', 'adjustment', '2026-04-12'],
    ]);
  });

  it('leaves the date unset when the account is missing, has no as-of, or one that is not a date', () => {
    const rows = [
      account({ accountId: 'no-as-of', openingBalanceAsOf: undefined }),
      account({ accountId: 'bad', openingBalanceAsOf: '12/04/2026' }),
      ledger('a', { studentAccountId: 'no-as-of' }),
      ledger('b', { studentAccountId: 'bad' }),
      ledger('c', { studentAccountId: 'gone' }),
    ];
    expect(planBackfill(rows).map((p) => p.effectiveDate)).toEqual([undefined, undefined, undefined]);
  });

  it('never takes a date from another tenant with the same account id', () => {
    const plan = planBackfill([account({ tenantId: 'other' }), ledger('e1')]);
    expect(plan[0].effectiveDate).toBeUndefined();
  });
});

describe('the write', () => {
  const p = { tenantId: T, entityKey: `LEDGER#${ACC}#e1`, entryId: 'e1', accountId: ACC, entryType: 'opening_balance', accountKey: 'BILLING_ACCOUNT#school-1#stu-1' };

  it('sets one attribute, only on a ledger entry that still has no date', () => {
    const u = buildUpdate('tbl', { ...p, effectiveDate: '2026-04-12' });
    expect(u.UpdateExpression).toBe('SET effectiveDate = :d');
    expect(u.ConditionExpression).toContain('entityType = :ledger');
    expect(u.ConditionExpression).toContain('attribute_not_exists(effectiveDate)');
    expect(u.ExpressionAttributeValues).toMatchObject({ ':d': '2026-04-12', ':ledger': 'LEDGER_ENTRY' });
  });

  it('the write is one transaction that also checks the account still has the date that was read (#831)', () => {
    const t = buildTransaction('tbl', { ...p, effectiveDate: '2026-04-12' });
    expect(t.TransactItems?.[0].ConditionCheck).toMatchObject({
      Key: { tenantId: T, entityKey: p.accountKey },
      ConditionExpression: 'openingBalanceAsOf = :d',
      ExpressionAttributeValues: { ':d': '2026-04-12' },
    });
    expect(t.TransactItems?.[1].Update?.UpdateExpression).toBe('SET effectiveDate = :d');
  });

  it('a lost condition is skipped_changed; other errors propagate; no date is never written', async () => {
    const send = jest.fn().mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }));
    expect(await applyOne({ send } as any, 'tbl', { ...p, effectiveDate: '2026-04-12' })).toBe('skipped_changed');
    send.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    expect(await applyOne({ send } as any, 'tbl', { ...p, effectiveDate: '2026-04-12' })).toBe('skipped_changed');
    send.mockRejectedValueOnce(new Error('boom'));
    await expect(applyOne({ send } as any, 'tbl', { ...p, effectiveDate: '2026-04-12' })).rejects.toThrow('boom');
    expect(await applyOne({ send } as any, 'tbl', p)).toBe('skipped_no_as_of');
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe('reading and running', () => {
  const rows = [account(), ledger('e1'), ledger('e2', { studentAccountId: 'gone' })];

  it('queries one tenant, or scans with --all-tenants, for accounts and ledger entries only', async () => {
    const send = jest.fn().mockResolvedValue({ Items: rows });
    const read: OpeningRow[] = [];
    for await (const row of readRows({ send } as any, { table: 'tbl', tenant: T })) read.push(row);
    for await (const row of readRows({ send } as any, { table: 'tbl' })) read.push(row);
    expect(read).toHaveLength(6);
    expect(send.mock.calls[0][0]).toBeInstanceOf(QueryCommand);
    expect(send.mock.calls[0][0].input.FilterExpression).toBe('entityType IN (:account, :ledger)');
    expect(send.mock.calls[1][0]).toBeInstanceOf(ScanCommand);
  });

  it('a dry run (the default) writes nothing and reports each row', async () => {
    const send = jest.fn().mockResolvedValue({ Items: rows });
    const lines: string[] = [];
    const { counts } = await run({ send } as any, parseArgs(['--table', 'tbl', '--region', 'r', '--tenant', T]), (l) => lines.push(l));
    expect(send.mock.calls.some(([c]) => c instanceof TransactWriteCommand || c instanceof UpdateCommand)).toBe(false);
    expect(counts).toMatchObject({ would_write: 1, skipped_no_as_of: 1, written: 0 });
    expect(lines).toEqual([
      'tenantId,accountId,entryId,entryType,effectiveDate,outcome',
      `${T},${ACC},e1,opening_balance,2026-04-12,would_write`,
      `${T},gone,e2,opening_balance,,skipped_no_as_of`,
    ]);
  });

  it('--apply writes, and --limit stops after N writes', async () => {
    const send = jest.fn().mockImplementation(async (c) => (c instanceof TransactWriteCommand ? {} : { Items: [account(), ledger('e1'), ledger('e2')] }));
    const { counts } = await run(
      { send } as any,
      parseArgs(['--table', 'tbl', '--region', 'r', '--tenant', T, '--apply', '--limit', '1']),
      () => undefined,
    );
    expect(counts).toMatchObject({ written: 1, not_attempted_limit: 1 });
    expect(send.mock.calls.filter(([c]) => c instanceof TransactWriteCommand)).toHaveLength(1);
  });

  it('CSV rows carry no amounts', () => {
    expect(toCsv({ tenantId: T, entityKey: 'k', entryId: 'e', accountId: ACC, entryType: 'adjustment', effectiveDate: '2026-04-12' }, 'written'))
      .toBe(`${T},${ACC},e,adjustment,2026-04-12,written`);
  });
});
