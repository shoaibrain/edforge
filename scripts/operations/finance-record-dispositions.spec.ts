import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { buildUpdate, parseArgs, parseEntries, plan, run } from './finance-record-dispositions';
import type { Rows } from './finance-remediate-cancelled-invoices';

const T = 'tenant-1';

function rows(): Rows {
  const acc = (accountId: string, schoolId: string) => ({
    tenantId: T, entityKey: `BILLING_ACCOUNT#${schoolId}#stu-1`, entityType: 'BILLING_ACCOUNT', accountId, schoolId, studentId: 'stu-1', balance: 0, version: 2,
  });
  return {
    accounts: [acc('a1', 's1'), acc('a2', 's2')] as any,
    invoices: [], ledger: [], creditNotes: [],
    payments: [
      { tenantId: T, entityKey: 'PAYMENT#s1#p1', entityType: 'PAYMENT', paymentId: 'p1', schoolId: 's1', status: 'voided', paidAt: 'not-a-date', version: 5 },
      { tenantId: T, entityKey: 'PAYMENT#s1#p2', entityType: 'PAYMENT', paymentId: 'p2', schoolId: 's1', status: 'voided', paidAt: '2099-01-01', version: 5 },
    ] as any,
  };
}

const fileFor = (over: object[] = []) => JSON.stringify([
  { check: 'ACCOUNT_SCHOOL_MISMATCH', accountId: 'a1', decision: 'test_data', note: 'audit probe account' },
  { check: 'ACCOUNT_SCHOOL_MISMATCH', accountId: 'a2', decision: 'test_data', note: 'audit probe account' },
  { check: 'PAID_AT_INVALID', paymentId: 'p1', decision: 'voided_keep', note: 'voided audit row' },
  { check: 'PAID_AT_INVALID', paymentId: 'p2', decision: 'voided_keep', note: 'voided audit row' },
  ...over,
]);

describe('parseArgs', () => {
  it('needs --tenant, refuses --all-tenants, dry run unless --apply', () => {
    const base = ['--table', 't', '--region', 'r'];
    expect(() => parseArgs(base)).toThrow(/--tenant/);
    expect(() => parseArgs([...base, '--tenant', T, '--all-tenants'])).toThrow(/no --all-tenants/);
    expect(parseArgs([...base, '--tenant', T, '--dispositions', 'd.json'])).toMatchObject({ apply: false, dispositions: 'd.json', actor: 'disposition-fin-9-7' });
  });
});

describe('parseEntries', () => {
  it('accepts known checks, ids, decisions and a note', () => {
    expect(parseEntries(fileFor())).toHaveLength(4);
  });
  it.each([
    [[{ check: 'LEDGER_VS_BALANCE', accountId: 'a1', decision: 'test_data', note: 'xxxxx' }], /check must be/],
    [[{ check: 'PAID_AT_INVALID', accountId: 'a1', decision: 'test_data', note: 'xxxxx' }], /needs paymentId/],
    [[{ check: 'PAID_AT_INVALID', paymentId: 'p1', decision: 'transfer', note: 'xxxxx' }], /decision for PAID_AT_INVALID/],
    [[{ check: 'PAID_AT_INVALID', paymentId: 'p1', decision: 'test_data', note: '' }], /note/],
  ])('refuses %j', (entries, msg) => {
    expect(() => parseEntries(JSON.stringify(entries))).toThrow(msg);
  });
});

describe('plan', () => {
  it('without a file, every reported row needs a disposition', () => {
    const p = plan(rows(), []);
    expect(p.open.map((v) => `${v.check}:${v.accountId ?? v.paymentId}`).sort()).toEqual([
      'ACCOUNT_SCHOOL_MISMATCH:a1', 'ACCOUNT_SCHOOL_MISMATCH:a2', 'PAID_AT_INVALID:p1', 'PAID_AT_INVALID:p2',
    ]);
  });
  it('an entry for a row the check does not report, or a duplicate, is unmatched', () => {
    const p = plan(rows(), parseEntries(fileFor([
      { check: 'PAID_AT_INVALID', paymentId: 'nope', decision: 'test_data', note: 'xxxxx' },
      { check: 'PAID_AT_INVALID', paymentId: 'p1', decision: 'test_data', note: 'again' },
    ])));
    expect(p.unmatched.map((e) => e.paymentId)).toEqual(['nope', 'p1']);
    expect(p.notes).toHaveLength(4);
  });
  it('the update appends one disposition, conditional on the version, and touches no money field', () => {
    const p = plan(rows(), parseEntries(fileFor()));
    const u = buildUpdate('tbl', p.notes[2], 'op', '2026-11-14T00:00:00.000Z');
    expect(u.ConditionExpression).toBe('attribute_exists(entityKey) AND #v = :version');
    expect(u.UpdateExpression).toBe('SET dispositions = list_append(if_not_exists(dispositions, :none), :d), updatedAt = :now, #v = #v + :one');
    expect(u.ExpressionAttributeValues![':d']).toEqual([{ check: 'PAID_AT_INVALID', decision: 'voided_keep', note: 'voided audit row', at: '2026-11-14T00:00:00.000Z', by: 'op', task: 'FIN-9.7' }]);
    expect(u.ExpressionAttributeValues![':version']).toBe(5);
  });
});

describe('run', () => {
  function fakeDoc(r: Rows) {
    const byPrefix: Record<string, unknown[]> = { 'BILLING_ACCOUNT#': r.accounts, 'INVOICE#': [], 'LEDGER#': [], 'CREDIT_NOTE#': [], 'PAYMENT#': r.payments };
    return { send: jest.fn(async (cmd: any) => {
      if (cmd instanceof UpdateCommand) return {};
      const items = byPrefix[cmd.input.ExpressionAttributeValues[':prefix']] ?? [];
      return { Items: items, ScannedCount: items.length };
    }) };
  }
  const args = { table: 'tbl', region: 'r', tenant: T, apply: false, actor: 'op' };

  it('the worksheet: no file, nothing written, exit 2 while rows need a disposition', async () => {
    const doc = fakeDoc(rows());
    const r = await run(doc as any, args, () => undefined);
    expect(r).toEqual({ counts: expect.objectContaining({ needs_disposition: 4, written: 0 }), exitCode: 2 });
    expect(doc.send.mock.calls.some(([c]) => c instanceof UpdateCommand)).toBe(false);
  });

  it('a bad entry refuses the whole file: nothing written', async () => {
    const doc = fakeDoc(rows());
    const file = fileFor([{ check: 'PAID_AT_INVALID', paymentId: 'nope', decision: 'test_data', note: 'xxxxx' }]);
    const r = await run(doc as any, { ...args, apply: true, dispositions: 'f' }, () => undefined, () => file);
    expect(r.counts).toMatchObject({ refused: 5, written: 0 });
    expect(r.exitCode).toBe(2);
    expect(doc.send.mock.calls.some(([c]) => c instanceof UpdateCommand)).toBe(false);
  });

  it('--apply writes one update per row; a changed row is skipped_changed', async () => {
    const doc = fakeDoc(rows());
    const r = await run(doc as any, { ...args, apply: true, dispositions: 'f' }, () => undefined, () => fileFor());
    expect(r).toEqual({ counts: expect.objectContaining({ written: 4 }), exitCode: 0 });
    const lost = fakeDoc(rows());
    lost.send.mockImplementation(async (cmd: any) => {
      if (cmd instanceof UpdateCommand) throw Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' });
      const p = cmd.input.ExpressionAttributeValues[':prefix'];
      const items = p === 'BILLING_ACCOUNT#' ? rows().accounts : p === 'PAYMENT#' ? rows().payments : [];
      return { Items: items, ScannedCount: items.length };
    });
    expect((await run(lost as any, { ...args, apply: true, dispositions: 'f' }, () => undefined, () => fileFor())).counts.skipped_changed).toBe(4);
  });
});
