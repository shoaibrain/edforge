/**
 * FIN-9.1 — the cancelled-invoice remediation against a real local DynamoDB.
 * The pre-#502 baseline is seeded as it was written: an issued invoice whose
 * debit posted, then a status change to cancelled with no reversal and no
 * amountDue change. The test runs a dry run, then --apply (books hold, the
 * reconciliation reads 0, one audit row per reversal, a second --apply is a
 * no-op), then --undo (balances and amounts back exactly).
 */
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { loadRows, reconcileRows, run, type Args } from '../../../../scripts/operations/finance-remediate-cancelled-invoices';
import { assertBooks } from './finance-books';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-remediate-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111901';
const OTHER = 'aaaaaaaa-1111-4111-8111-111111112901';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222901';

describe('FIN-9.1 cancelled-invoice remediation (real local DynamoDB)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  const put = (item: Record<string, unknown>) => doc.send(new PutCommand({ TableName: TABLE, Item: item }));
  const get = async (entityKey: string, tenantId = TENANT) =>
    (await doc.send(new GetCommand({ TableName: TABLE, Key: { tenantId, entityKey }, ConsistentRead: true }))).Item!;
  const books = (n: string) => assertBooks({ doc, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId: `stu-${n}` });
  const args = (over: Partial<Args> = {}): Args => ({ table: TABLE, region: 'local', tenant: TENANT, apply: false, undo: false, actor: 'op-test', ...over });
  const silent = () => undefined;

  async function seedStudent(tenantId: string, n: string, invoices: Array<{ id: string; total: number; paid?: number; due?: number; status?: string; posted?: boolean }>, balance: number) {
    const accountId = `acct-${n}`;
    await put({
      tenantId, entityKey: `BILLING_ACCOUNT#${SCHOOL}#stu-${n}`, entityType: 'BILLING_ACCOUNT', accountId, schoolId: SCHOOL, studentId: `stu-${n}`,
      balance, totalPaid: invoices.reduce((t, i) => t + (i.paid ?? 0), 0), version: 4, createdAt: '2026-06-01T00:00:00.000Z',
    });
    for (const inv of invoices) {
      await put({
        tenantId, entityKey: `INVOICE#${SCHOOL}#${inv.id}`, entityType: 'INVOICE', invoiceId: inv.id, invoiceNumber: `INV-${inv.id}`,
        schoolId: SCHOOL, studentId: `stu-${n}`, status: inv.status ?? 'cancelled', grandTotal: inv.total, amountPaid: inv.paid ?? 0,
        amountDue: inv.due ?? inv.total - (inv.paid ?? 0), version: 3,
      });
      if (inv.posted !== false) {
        await put({
          tenantId, entityKey: `LEDGER#${accountId}#d-${inv.id}`, entityType: 'LEDGER_ENTRY', entryId: `d-${inv.id}`, studentAccountId: accountId,
          entryType: 'invoice', referenceId: inv.id, debit: inv.total, credit: 0, date: '2026-06-10',
        });
      }
      if (inv.paid) {
        await put({
          tenantId, entityKey: `LEDGER#${accountId}#p-${inv.id}`, entityType: 'LEDGER_ENTRY', entryId: `p-${inv.id}`, studentAccountId: accountId,
          entryType: 'payment', referenceId: `pay-${inv.id}`, debit: 0, credit: inv.paid, date: '2026-06-11',
        });
      }
    }
  }

  const dump = async (tenantId = TENANT) => {
    const out: Record<string, unknown>[] = [];
    let key: Record<string, unknown> | undefined;
    do {
      const r = await doc.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'tenantId = :t', ExpressionAttributeValues: { ':t': tenantId }, ExclusiveStartKey: key, ConsistentRead: true }));
      out.push(...(r.Items ?? []));
      key = r.LastEvaluatedKey;
    } while (key);
    return out;
  };

  beforeAll(async () => {
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    await raw.send(new CreateTableCommand({
      TableName: TABLE, BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'tenantId', KeyType: 'HASH' }, { AttributeName: 'entityKey', KeyType: 'RANGE' }],
      AttributeDefinitions: [{ AttributeName: 'tenantId', AttributeType: 'S' }, { AttributeName: 'entityKey', AttributeType: 'S' }],
    }));
    doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    // 1: two cancelled invoices still owed (one account, one transaction)
    await seedStudent(TENANT, '1', [{ id: 'c1', total: 3799 }, { id: 'c2', total: 500 }], 4299);
    // 2: cancelled before it posted, amountDue never zeroed
    await seedStudent(TENANT, '2', [{ id: 'c3', total: 1200, posted: false }], 0);
    // 3: part-paid, cancelled, amountDue zeroed by hand, receivable never reversed
    await seedStudent(TENANT, '3', [{ id: 'c4', total: 2000, paid: 500, due: 0 }], 1500);
    // 4: a live invoice with clean books
    await seedStudent(TENANT, '4', [{ id: 'live', total: 900, status: 'issued' }], 900);
    // another tenant with the same pre-#502 shape: never read, never written
    await seedStudent(OTHER, '1', [{ id: 'c1', total: 3799 }], 3799);
  });

  afterAll(async () => {
    await raw.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => undefined);
    raw.destroy();
  });

  it('the seeded baseline reads as the pre-#502 rows', async () => {
    const checks = reconcileRows(await loadRows(doc, TABLE, TENANT)).map((v) => v.check).sort();
    expect(checks).toEqual(['CANCELLED_STILL_OWED', 'CANCELLED_STILL_OWED', 'DOCUMENTS_VS_BALANCE', 'INVOICE_IDENTITY']);
    await books('4');
  });

  it('a dry run writes nothing', async () => {
    const before = await dump();
    const r = await run(doc, args(), silent);
    expect(r.counts).toMatchObject({ would_write: 4, written: 0, untouched: 0 });
    expect(await dump()).toEqual(before);
  });

  it('--apply: the reconciliation reads 0, every student\'s books hold, one audit row per reversal', async () => {
    const otherBefore = await dump(OTHER);
    const r = await run(doc, args({ apply: true }), silent);
    expect(r).toMatchObject({ exitCode: 0, counts: { written: 4 } });
    expect(reconcileRows(await loadRows(doc, TABLE, TENANT))).toEqual([]);
    for (const s of ['1', '2', '3', '4']) await books(s);

    expect((await get(`BILLING_ACCOUNT#${SCHOOL}#stu-1`)).balance).toBe(0);
    expect((await get(`BILLING_ACCOUNT#${SCHOOL}#stu-3`)).balance).toBe(0);
    expect((await get(`INVOICE#${SCHOOL}#c1`)).amountDue).toBe(0);
    expect((await get(`INVOICE#${SCHOOL}#c3`)).amountDue).toBe(0);
    expect((await get(`INVOICE#${SCHOOL}#c1`)).remediations).toEqual([expect.objectContaining({ task: 'FIN-9.1', kind: 'reverse_receivable', amount: 3799, previousAmountDue: 3799 })]);

    const rows = await dump();
    const audits = rows.filter((x) => x.entityType === 'FINANCE_AUDIT');
    expect(audits.map((a) => [a.subjectId, a.action, a.amount]).sort()).toEqual([
      ['c1', 'invoice.cancelled', 3799], ['c2', 'invoice.cancelled', 500], ['c4', 'invoice.cancelled', 1500],
    ]);
    const reversals = rows.filter((x) => x.entityType === 'LEDGER_ENTRY' && x.entryType === 'adjustment');
    expect(reversals.map((e) => [e.referenceId, e.debit, e.credit]).sort()).toEqual([['c1', -3799, 0], ['c2', -500, 0], ['c4', -1500, 0]]);
    expect(await dump(OTHER)).toEqual(otherBefore);
  });

  it('a second --apply finds nothing to do', async () => {
    const before = await dump();
    const r = await run(doc, args({ apply: true }), silent);
    expect(r.counts).toMatchObject({ written: 0, would_write: 0 });
    expect(await dump()).toEqual(before);
  });

  it('--undo puts balances and amounts back exactly, with compensating entries and audit rows', async () => {
    const r = await run(doc, args({ apply: true, undo: true }), silent);
    expect(r).toMatchObject({ exitCode: 0, counts: { written: 4 } });
    expect((await get(`BILLING_ACCOUNT#${SCHOOL}#stu-1`)).balance).toBe(4299);
    expect((await get(`BILLING_ACCOUNT#${SCHOOL}#stu-3`)).balance).toBe(1500);
    expect((await get(`INVOICE#${SCHOOL}#c1`)).amountDue).toBe(3799);
    expect((await get(`INVOICE#${SCHOOL}#c3`)).amountDue).toBe(1200);
    expect((await get(`INVOICE#${SCHOOL}#c4`)).amountDue).toBe(0);
    const rows = await dump();
    expect(rows.filter((x) => x.entityType === 'FINANCE_AUDIT')).toHaveLength(6);
    const violations = reconcileRows(await loadRows(doc, TABLE, TENANT));
    expect(violations.filter((v) => v.check === 'LEDGER_VS_BALANCE')).toEqual([]);
    // nothing left to undo
    expect((await run(doc, args({ apply: true, undo: true }), silent)).counts.written).toBe(0);
  });

  it('remediate again after the undo: the reconciliation reads 0 and the books hold', async () => {
    const r = await run(doc, args({ apply: true }), silent);
    expect(r).toMatchObject({ exitCode: 0, counts: { written: 4 } });
    expect(reconcileRows(await loadRows(doc, TABLE, TENANT))).toEqual([]);
    for (const s of ['1', '2', '3', '4']) await books(s);
    const rows = await dump();
    const audits = rows.filter((x) => x.entityType === 'FINANCE_AUDIT');
    expect(audits.filter((a) => a.action === 'invoice.issued')).toHaveLength(3);
    const lines = rows.filter((x) => x.entityType === 'LEDGER_ENTRY' && x.entryType === 'adjustment').map((e) => e.description as string);
    expect(lines.every((d) => !/FIN-|#\d/.test(d))).toBe(true);
  });
});
