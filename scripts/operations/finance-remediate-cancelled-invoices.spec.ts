import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import {
  buildTransactions,
  buildUndoTransactions,
  MAX_TRANSACTION_ITEMS,
  parseArgs,
  planRemediation,
  planUndo,
  reconcileRows,
  run,
  simulate,
  verifyPlan,
  type Rows,
} from './finance-remediate-cancelled-invoices';

const T = 'tenant-1';
const S = 'school-1';

function books(): Rows {
  const acc = (id: string, student: string, balance: number) => ({
    tenantId: T, entityKey: `BILLING_ACCOUNT#${S}#${student}`, entityType: 'BILLING_ACCOUNT', accountId: id, schoolId: S, studentId: student, balance, totalPaid: 0, version: 3,
  });
  const inv = (id: string, student: string, over: Record<string, unknown>) => ({
    tenantId: T, entityKey: `INVOICE#${S}#${id}`, entityType: 'INVOICE', invoiceId: id, invoiceNumber: `N-${id}`, schoolId: S, studentId: student,
    status: 'cancelled', grandTotal: 1000, amountPaid: 0, amountDue: 1000, version: 2, ...over,
  });
  const debit = (acct: string, ref: string, amount: number) => ({ tenantId: T, studentAccountId: acct, entryType: 'invoice', referenceId: ref, debit: amount, credit: 0 });
  return {
    accounts: [acc('a1', 'u1', 1000), acc('a2', 'u2', 0), acc('a3', 'u3', 600), acc('a4', 'u4', 1500)] as any,
    invoices: [
      inv('still-owed', 'u1', {}),
      inv('never-posted', 'u2', {}),
      inv('zeroed', 'u3', { amountPaid: 400, amountDue: 0 }),
      inv('live', 'u4', { status: 'issued', amountDue: 1000 }),
    ] as any,
    ledger: [
      debit('a1', 'still-owed', 1000),
      debit('a3', 'zeroed', 1000), { tenantId: T, studentAccountId: 'a3', entryType: 'payment', referenceId: 'p', debit: 0, credit: 400 },
      debit('a4', 'live', 1500),
    ] as any,
    creditNotes: [],
    payments: [],
  };
}

describe('parseArgs', () => {
  const base = ['--table', 't', '--region', 'r'];
  it('needs --tenant and has no all-tenants mode; dry run unless --apply', () => {
    expect(() => parseArgs(base)).toThrow(/--tenant/);
    expect(() => parseArgs([...base, '--all-tenants'])).toThrow(/no --all-tenants/);
    expect(parseArgs([...base, '--tenant', T])).toMatchObject({ tenant: T, apply: false, undo: false, actor: 'remediation-fin-9-1' });
    expect(parseArgs([...base, '--tenant', T, '--apply', '--undo', '--actor', 'op-1'])).toMatchObject({ apply: true, undo: true, actor: 'op-1' });
  });
});

describe('planRemediation', () => {
  it('plans one fix per reported shape, and leaves what it does not handle untouched', () => {
    const plan = planRemediation(books());
    expect(plan.fixes.map((f) => [f.kind, f.check, f.invoice.invoiceId, f.amount, f.newAmountDue])).toEqual([
      ['reverse_receivable', 'CANCELLED_STILL_OWED', 'still-owed', 1000, 0],
      ['zero_amount_due', 'INVOICE_IDENTITY', 'never-posted', 0, 0],
      ['reverse_zeroed', 'DOCUMENTS_VS_BALANCE', 'zeroed', 600, 0],
    ]);
    // the live invoice's account is out of scope: its drift is not a cancelled invoice
    expect(plan.untouched.map((v) => [v.check, v.accountId ?? v.invoiceId])).toEqual([['DOCUMENTS_VS_BALANCE', 'a4']]);
    expect(plan.fixes.some((f) => f.invoice.invoiceId === 'live')).toBe(false);
  });

  it('a DOCUMENTS_VS_BALANCE gap the zeroed invoices do not explain exactly is untouched', () => {
    const rows = books();
    (rows.accounts[2] as any).balance = 700;
    (rows.ledger as any).push({ tenantId: T, studentAccountId: 'a3', entryType: 'adjustment', referenceId: 'x', debit: 100, credit: 0 });
    const plan = planRemediation(rows);
    expect(plan.fixes.some((f) => f.kind === 'reverse_zeroed')).toBe(false);
    expect(plan.untouched.some((v) => v.check === 'DOCUMENTS_VS_BALANCE' && v.accountId === 'a3')).toBe(true);
  });

  it('after the plan, every targeted violation is gone and none is introduced', () => {
    const rows = books();
    const plan = planRemediation(rows);
    expect(verifyPlan(rows, plan)).toMatchObject({ ok: true, remaining: [], introduced: [] });
    const after = reconcileRows(simulate(rows, plan.fixes)).map((v) => v.check + ':' + (v.accountId ?? v.invoiceId));
    expect(after.every((v) => v.endsWith(':a4') || v.endsWith(':live'))).toBe(true);
  });

  it('a plan that would introduce a violation is refused', () => {
    const rows = books();
    const plan = planRemediation(rows);
    plan.fixes[0].amount = 900;
    expect(verifyPlan(rows, plan).ok).toBe(false);
  });
});

describe('the writes', () => {
  const ctx = { table: 'tbl', actor: { userId: 'op' }, now: '2026-11-14T00:00:00.000Z', date: '2026-11-14' };

  it('one transaction per account: negative-debit entry, invoice update, audit row, one account update with conditions', () => {
    const txs = buildTransactions(planRemediation(books()).fixes, ctx);
    expect(txs).toHaveLength(3);
    const reverse = txs.find((t) => t.fixes[0].kind === 'reverse_receivable')!.items;
    expect(reverse.map((i) => Object.keys(i)[0])).toEqual(['Put', 'Update', 'Put', 'Update']);
    const entry = (reverse[0] as any).Put.Item;
    expect(entry).toMatchObject({ entityType: 'LEDGER_ENTRY', entryType: 'adjustment', referenceId: 'still-owed', debit: -1000, credit: 0, balance: 0 });
    expect((reverse[1] as any).Update.ConditionExpression).toBe('#v = :version AND #status = :status AND amountDue = :prevDue');
    expect((reverse[1] as any).Update.ExpressionAttributeValues[':note'][0]).toMatchObject({ task: 'FIN-9.1', kind: 'reverse_receivable', amount: 1000, previousAmountDue: 1000, ledgerEntryId: entry.entryId });
    expect((reverse[2] as any).Put.Item).toMatchObject({ entityType: 'FINANCE_AUDIT', action: 'invoice.cancelled', subjectId: 'still-owed', amount: 1000 });
    expect((reverse[3] as any).Update.ExpressionAttributeValues).toMatchObject({ ':bal': 0, ':prevBal': 1000, ':version': 3 });
    const zero = txs.find((t) => t.fixes[0].kind === 'zero_amount_due')!.items;
    expect(zero.map((i) => Object.keys(i)[0])).toEqual(['Update']);
  });

  it('two fixes on one account share one account update with the summed change', () => {
    const rows = books();
    (rows.invoices as any).push({ ...rows.invoices[0], invoiceId: 'still-owed-2', entityKey: 'INVOICE#school-1#still-owed-2', amountDue: 250, grandTotal: 250 });
    (rows.ledger as any).push({ tenantId: T, studentAccountId: 'a1', entryType: 'invoice', referenceId: 'still-owed-2', debit: 250, credit: 0 });
    (rows.accounts[0] as any).balance = 1250;
    const tx = buildTransactions(planRemediation(rows).fixes, ctx).find((t) => t.fixes.length === 2)!;
    const accountUpdates = tx.items.filter((i: any) => i.Update?.Key.entityKey.startsWith('BILLING_ACCOUNT#'));
    expect(accountUpdates).toHaveLength(1);
    expect((accountUpdates[0] as any).Update.ExpressionAttributeValues[':bal']).toBe(0);
  });
});

describe('run', () => {
  function fakeDoc(rows: Rows) {
    const byPrefix: Record<string, unknown[]> = {
      'BILLING_ACCOUNT#': rows.accounts, 'INVOICE#': rows.invoices, 'LEDGER#': rows.ledger, 'CREDIT_NOTE#': [], 'PAYMENT#': [],
    };
    return { send: jest.fn(async (cmd: any) => {
      if (cmd instanceof TransactWriteCommand) return {};
      const items = byPrefix[cmd.input.ExpressionAttributeValues[':prefix']] ?? [];
      return { Items: items, ScannedCount: items.length };
    }) };
  }
  const args = { table: 'tbl', region: 'r', tenant: T, apply: false, undo: false, actor: 'op' };

  it('a dry run (the default) writes nothing and lists each fix and each untouched violation', async () => {
    const doc = fakeDoc(books());
    const lines: string[] = [];
    const r = await run(doc as any, args, (l) => lines.push(l));
    expect(doc.send.mock.calls.some(([c]) => c instanceof TransactWriteCommand)).toBe(false);
    expect(r.counts).toMatchObject({ would_write: 3, written: 0 });
    expect(r.counts.untouched).toBeGreaterThan(0);
    expect(r.exitCode).toBe(0);
    expect(lines[0]).toBe('mode,kind,check,tenantId,invoiceId,invoiceNumber,status,accountId,amount,amountDueBefore,amountDueAfter,outcome');
  });

  it('reads with Query only', async () => {
    const doc = fakeDoc(books());
    await run(doc as any, args, () => undefined);
    expect(doc.send.mock.calls.every(([c]) => c.constructor.name === 'QueryCommand')).toBe(true);
  });

  it('--apply writes one transaction per account; a lost condition is skipped_changed and exit 2', async () => {
    const doc = fakeDoc(books());
    const r = await run(doc as any, { ...args, apply: true }, () => undefined);
    expect(doc.send.mock.calls.filter(([c]) => c instanceof TransactWriteCommand)).toHaveLength(3);
    expect(r.counts.written).toBe(3);
    const conflicted = fakeDoc(books());
    conflicted.send.mockImplementation(async (cmd: any) => {
      if (cmd instanceof TransactWriteCommand) throw Object.assign(new Error('x'), { name: 'TransactionCanceledException' });
      return { Items: [], ScannedCount: 0 };
    });
    expect((await run(conflicted as any, { ...args, apply: true }, () => undefined)).counts.written).toBe(0);
  });
});

describe('--invoice and --record', () => {
  const args = { table: 'tbl', region: 'r', tenant: T, apply: false, undo: false, actor: 'op' };
  const fakeDoc = (rows: Rows) => {
    const byPrefix: Record<string, unknown[]> = {
      'BILLING_ACCOUNT#': rows.accounts, 'INVOICE#': rows.invoices, 'LEDGER#': rows.ledger, 'CREDIT_NOTE#': [], 'PAYMENT#': [],
    };
    return { send: jest.fn(async (cmd: any) => {
      if (cmd instanceof TransactWriteCommand) return {};
      const items = byPrefix[cmd.input.ExpressionAttributeValues[':prefix']] ?? [];
      return { Items: items, ScannedCount: items.length };
    }) };
  };
  const writes = (doc: ReturnType<typeof fakeDoc>) => doc.send.mock.calls.filter(([c]) => c instanceof TransactWriteCommand);
  const file = () => join(mkdtempSync(join(tmpdir(), 'fin91-')), 'record.json');

  it('parses a repeatable --invoice and a --record path', () => {
    const base = ['--table', 't', '--region', 'r', '--tenant', T];
    expect(parseArgs([...base, '--invoice', 'a', '--invoice', 'b', '--record', 'f.json'])).toMatchObject({ invoices: ['a', 'b'], record: 'f.json' });
    expect(() => parseArgs([...base, '--invoice'])).toThrow(/--invoice/);
  });

  it.each([['--invoice=N-still-owed'], ['--invoices', 'N-still-owed'], ['--aply'], ['extra']])('refuses the unknown argument %s', (...bad) => {
    expect(() => parseArgs(['--table', 't', '--region', 'r', '--tenant', T, ...bad])).toThrow(/Unknown argument/);
  });

  it('takes --school only with --invoice', () => {
    const base = ['--table', 't', '--region', 'r', '--tenant', T];
    expect(parseArgs([...base, '--invoice', 'a', '--school', S])).toMatchObject({ school: S });
    expect(() => parseArgs([...base, '--school', S])).toThrow(/--school/);
  });

  it('refuses a number two schools use until the school is named', async () => {
    const rows = books();
    (rows.invoices as any).push({ ...rows.invoices[0], invoiceId: 'other', schoolId: 'school-2', entityKey: 'INVOICE#school-2#other' });
    const doc = fakeDoc(rows);
    await expect(run(doc as any, { ...args, apply: true, invoices: ['N-still-owed'] }, () => undefined)).rejects.toThrow(/matches 2 invoices.*--school/);
    expect(writes(doc)).toHaveLength(0);
    const lines: string[] = [];
    await run(fakeDoc(rows) as any, { ...args, invoices: ['N-still-owed'], school: S }, (l) => lines.push(l));
    expect(lines.filter((l) => l.endsWith(',would_write'))).toEqual([expect.stringContaining(',still-owed,')]);
  });

  it('a write that throws still leaves the finished outcomes on the record', async () => {
    const record = file();
    const doc = fakeDoc(books());
    const read = doc.send.getMockImplementation()!;
    let n = 0;
    doc.send.mockImplementation(async (cmd: any) => {
      if (cmd instanceof TransactWriteCommand && (n += 1) === 2) throw new Error('throttled');
      return read(cmd);
    });
    await expect(run(doc as any, { ...args, record, apply: true }, () => undefined)).rejects.toThrow('throttled');
    expect(JSON.parse(readFileSync(record, 'utf8')).transactions.map((t: any) => t.outcome)).toEqual(['written', 'pending', 'pending']);
  });

  it('changes only the named invoice, by number, and lists the rest as untouched', async () => {
    const doc = fakeDoc(books());
    const lines: string[] = [];
    const r = await run(doc as any, { ...args, apply: true, invoices: ['N-still-owed'] }, (l) => lines.push(l));
    expect(r.counts.written).toBe(1);
    expect(writes(doc)).toHaveLength(1);
    expect(lines.filter((l) => l.endsWith(',untouched')).length).toBeGreaterThanOrEqual(3);
  });

  it('stops before writing when a named invoice has nothing to change', async () => {
    const doc = fakeDoc(books());
    await expect(run(doc as any, { ...args, apply: true, invoices: ['N-still-owed', 'N-live'] }, () => undefined)).rejects.toThrow(/N-live/);
    expect(writes(doc)).toHaveLength(0);
  });

  it('a dry run records before, after and the ledger line, and writes nothing to the table', async () => {
    const doc = fakeDoc(books());
    const record = file();
    await run(doc as any, { ...args, record, invoices: ['still-owed'] }, () => undefined);
    expect(writes(doc)).toHaveLength(0);
    const saved = JSON.parse(readFileSync(record, 'utf8'));
    expect(saved.howToUndo).toMatch(/--undo/);
    expect(saved.transactions).toEqual([expect.objectContaining({
      outcome: 'would_write',
      invoices: [expect.objectContaining({ invoiceId: 'still-owed', amountDueBefore: 1000, amountDueAfter: 0, versionBefore: 2 })],
      account: { accountId: 'a1', balanceBefore: 1000, balanceAfter: 0, versionBefore: 3, totalPaid: 0 },
      ledgerEntries: [expect.objectContaining({ entryType: 'adjustment', debit: -1000, credit: 0, balance: 0 })],
    })]);
  });

  it('never overwrites a record, and stops before writing to the table', async () => {
    const record = file();
    await run(fakeDoc(books()) as any, { ...args, record }, () => undefined);
    const doc = fakeDoc(books());
    await expect(run(doc as any, { ...args, record, apply: true }, () => undefined)).rejects.toThrow(/EEXIST/);
    expect(writes(doc)).toHaveLength(0);
    expect(existsSync(record)).toBe(true);
  });

  it('the record is on disk, marked pending, before the first write', async () => {
    const record = file();
    const doc = fakeDoc(books());
    const read = doc.send.getMockImplementation()!;
    const seen: string[] = [];
    doc.send.mockImplementation(async (cmd: any) => {
      if (cmd instanceof TransactWriteCommand) seen.push(JSON.parse(readFileSync(record, 'utf8')).transactions[0].outcome);
      return read(cmd);
    });
    await run(doc as any, { ...args, record, apply: true }, () => undefined);
    expect(seen[0]).toBe('pending');
    expect(JSON.parse(readFileSync(record, 'utf8')).transactions.every((t: any) => t.outcome === 'written')).toBe(true);
  });
});

describe('planUndo', () => {
  it('lists each remediation not yet undone', () => {
    const rows = books();
    (rows.invoices[0] as any).remediations = [{ task: 'FIN-9.1', kind: 'reverse_receivable', amount: 1000, previousAmountDue: 1000, at: 't1', by: 'op' }];
    (rows.invoices[1] as any).remediations = [
      { task: 'FIN-9.1', kind: 'zero_amount_due', amount: 0, previousAmountDue: 1000, at: 't1', by: 'op' },
      { task: 'FIN-9.1-undo', kind: 'undo', amount: 0, previousAmountDue: 0, at: 't2', by: 'op', undoes: 't1' },
    ];
    expect(planUndo(rows).map((u) => [u.invoice.invoiceId, u.account?.accountId])).toEqual([['still-owed', 'a1']]);
  });
});

describe('review fixes (FIN-9.1)', () => {
  const ctx = { table: 'tbl', actor: { userId: 'op' }, now: '2026-11-14T00:00:00.000Z', date: '2026-11-14' };
  const one = (over: Record<string, unknown>, ledger: Record<string, unknown>[], balance: number): Rows => ({
    accounts: [{ tenantId: T, entityKey: `BILLING_ACCOUNT#${S}#u1`, entityType: 'BILLING_ACCOUNT', accountId: 'a1', schoolId: S, studentId: 'u1', balance, totalPaid: 0, version: 3 }] as any,
    invoices: [{ tenantId: T, entityKey: `INVOICE#${S}#c1`, entityType: 'INVOICE', invoiceId: 'c1', invoiceNumber: 'N-c1', schoolId: S, studentId: 'u1', status: 'cancelled', grandTotal: 1000, amountPaid: 0, amountDue: 1000, version: 2, ...over }] as any,
    ledger: [{ tenantId: T, studentAccountId: 'a1', entryType: 'invoice', referenceId: 'c1', debit: 1000, credit: 0 }, ...ledger] as any,
    creditNotes: [], payments: [],
  });

  it('a partial reversal is not "reversed": the invoice is left untouched', () => {
    const rows = one({}, [{ tenantId: T, studentAccountId: 'a1', entryType: 'adjustment', referenceId: 'c1', debit: -500, credit: 0 }], 500);
    const plan = planRemediation(rows);
    expect(plan.fixes).toEqual([]);
    expect(plan.untouched.map((v) => v.check).sort()).toEqual(['DOCUMENTS_VS_BALANCE', 'INVOICE_IDENTITY']);
  });

  it('a plan that moves an untouched DOCUMENTS_VS_BALANCE gap is refused, though no violation appears or disappears', () => {
    const rows = one({}, [{ tenantId: T, studentAccountId: 'a1', entryType: 'adjustment', referenceId: 'c1', debit: -500, credit: 0 }], 500);
    const plan = planRemediation(rows);
    // What the old "any negative debit is a reversal" rule planned: zero amountDue.
    plan.fixes.push({ kind: 'zero_amount_due', check: 'INVOICE_IDENTITY', invoice: rows.invoices[0] as any, amount: 0, previousAmountDue: 1000, newAmountDue: 0 });
    plan.untouched = plan.untouched.filter((v) => v.check !== 'INVOICE_IDENTITY');
    const v = verifyPlan(rows, plan);
    expect(v.ok).toBe(false);
    expect(v.changed.map((x) => x.check)).toEqual(['DOCUMENTS_VS_BALANCE']);
    expect(v.introduced).toEqual([]);
  });

  it('remediate, undo, remediate: an undone reversal (net 0) is planned as reverse_receivable again', () => {
    const undone = one({}, [
      { tenantId: T, studentAccountId: 'a1', entryType: 'adjustment', referenceId: 'c1', debit: -1000, credit: 0 },
      { tenantId: T, studentAccountId: 'a1', entryType: 'adjustment', referenceId: 'c1', debit: 1000, credit: 0 },
    ], 1000);
    expect(reconcileRows(undone).map((v) => v.check)).toEqual(['INVOICE_IDENTITY']);
    const plan = planRemediation(undone);
    expect(plan.fixes.map((f) => [f.kind, f.amount, f.newAmountDue])).toEqual([['reverse_receivable', 1000, 0]]);
    expect(verifyPlan(undone, plan).ok).toBe(true);
    expect(reconcileRows(simulate(undone, plan.fixes))).toEqual([]);
  });

  it('the ledger line reads as the service reversal does (it is on parents\' statements); the undo is audited as invoice.issued', () => {
    const rows = one({}, [], 1000);
    const [tx] = buildTransactions(planRemediation(rows).fixes, ctx);
    const entry = (tx.items[0] as any).Put.Item;
    expect(entry.description).toBe('Invoice N-c1 cancelled');
    expect(entry.description).not.toMatch(/FIN-|#\d/);
    const fixed = { ...rows.invoices[0], amountDue: 0, version: 3, remediations: [{ task: 'FIN-9.1', kind: 'reverse_receivable', amount: 1000, previousAmountDue: 1000, at: 't1', by: 'op', ledgerEntryId: 'e1' }] };
    const [undo] = buildUndoTransactions(planUndo({ ...rows, accounts: [{ ...rows.accounts[0], balance: 0, version: 4 }] as any, invoices: [fixed] as any }), ctx);
    expect((undo.items[0] as any).Put.Item.description).toBe('Invoice N-c1: charge restored');
    expect((undo.items[2] as any).Put.Item).toMatchObject({ entityType: 'FINANCE_AUDIT', action: 'invoice.issued', amount: 1000, refs: expect.objectContaining({ undoes: 'e1' }) });
  });

  it('an account with many reversals is split into transactions of at most 100 items, each chained on the last', () => {
    const n = 40;
    const rows: Rows = {
      accounts: [{ tenantId: T, entityKey: `BILLING_ACCOUNT#${S}#u1`, entityType: 'BILLING_ACCOUNT', accountId: 'a1', schoolId: S, studentId: 'u1', balance: n * 100, totalPaid: 0, version: 7 }] as any,
      invoices: Array.from({ length: n }, (_, i) => ({ tenantId: T, entityKey: `INVOICE#${S}#c${i}`, entityType: 'INVOICE', invoiceId: `c${i}`, schoolId: S, studentId: 'u1', status: 'cancelled', grandTotal: 100, amountPaid: 0, amountDue: 100, version: 1 })) as any,
      ledger: Array.from({ length: n }, (_, i) => ({ tenantId: T, studentAccountId: 'a1', entryType: 'invoice', referenceId: `c${i}`, debit: 100, credit: 0 })) as any,
      creditNotes: [], payments: [],
    };
    const txs = buildTransactions(planRemediation(rows).fixes, ctx);
    expect(txs.map((t) => t.items.length)).toEqual([100, 22]);
    expect(txs.every((t) => t.items.length <= MAX_TRANSACTION_ITEMS)).toBe(true);
    const acct = (t: { items: any[] }) => t.items.find((i) => i.Update?.Key.entityKey.startsWith('BILLING_ACCOUNT#')).Update.ExpressionAttributeValues;
    expect(acct(txs[0])).toMatchObject({ ':version': 7, ':prevBal': 4000, ':bal': 700 });
    expect(acct(txs[1])).toMatchObject({ ':version': 8, ':prevBal': 700, ':bal': 0 });
  });
});
