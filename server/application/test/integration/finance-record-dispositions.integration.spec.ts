/**
 * FIN-9.7 — dispositions against a real local DynamoDB: the worksheet lists
 * the cross-school accounts and invalid-paidAt payments, --apply annotates
 * them, both checks then read 0 (the scheduled reconciliation agrees), no
 * money field moved, and another tenant is untouched.
 */
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { run, type Args } from '../../../../scripts/operations/finance-record-dispositions';
import { loadRows, reconcileRows } from '../../../../scripts/operations/finance-remediate-cancelled-invoices';
import { runReconciliation } from '../../../lib/finance-reconciliation/lambda/handler';
import { assertBooks } from './finance-books';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-dispositions-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111907';
const OTHER = 'aaaaaaaa-1111-4111-8111-111111112907';
const S1 = 'bbbbbbbb-2222-4222-8222-222222222907';
const S2 = 'bbbbbbbb-2222-4222-8222-222222223907';

describe('FIN-9.7 dispositions (real local DynamoDB)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  const put = (item: Record<string, unknown>) => doc.send(new PutCommand({ TableName: TABLE, Item: item }));
  const args = (over: Partial<Args> = {}): Args => ({ table: TABLE, region: 'local', tenant: TENANT, apply: false, actor: 'op-test', ...over });
  const dump = async (tenantId: string) =>
    (await doc.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'tenantId = :t', ExpressionAttributeValues: { ':t': tenantId }, ConsistentRead: true }))).Items ?? [];

  async function seed(tenantId: string) {
    for (const [school, acc] of [[S1, 'acct-1'], [S2, 'acct-2']]) {
      await put({ tenantId, entityKey: `BILLING_ACCOUNT#${school}#stu-907`, entityType: 'BILLING_ACCOUNT', accountId: acc, schoolId: school, studentId: 'stu-907', balance: 0, totalPaid: 0, version: 1 });
    }
    for (const [id, paidAt] of [['pay-1', 'not-a-date'], ['pay-2', '2099-01-01']]) {
      await put({ tenantId, entityKey: `PAYMENT#${S1}#${id}`, entityType: 'PAYMENT', paymentId: id, schoolId: S1, studentId: 'stu-907', status: 'voided', amount: 100, paidAt, version: 3 });
    }
  }

  const file = JSON.stringify([
    { check: 'ACCOUNT_SCHOOL_MISMATCH', accountId: 'acct-1', decision: 'billed_in_error', note: 'second account opened before F-19 was fixed' },
    { check: 'ACCOUNT_SCHOOL_MISMATCH', accountId: 'acct-2', decision: 'billed_in_error', note: 'second account opened before F-19 was fixed' },
    { check: 'PAID_AT_INVALID', paymentId: 'pay-1', decision: 'test_data', note: 'audit round row, voided' },
    { check: 'PAID_AT_INVALID', paymentId: 'pay-2', decision: 'test_data', note: 'audit round row, voided' },
  ]);

  beforeAll(async () => {
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    await raw.send(new CreateTableCommand({
      TableName: TABLE, BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'tenantId', KeyType: 'HASH' }, { AttributeName: 'entityKey', KeyType: 'RANGE' }],
      AttributeDefinitions: [{ AttributeName: 'tenantId', AttributeType: 'S' }, { AttributeName: 'entityKey', AttributeType: 'S' }],
    }));
    doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    await seed(TENANT);
    await seed(OTHER);
  });

  afterAll(async () => {
    await raw.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => undefined);
    raw.destroy();
  });

  it('the worksheet lists the four rows and writes nothing', async () => {
    const before = await dump(TENANT);
    const lines: string[] = [];
    const r = await run(doc, args(), (l) => lines.push(l));
    expect(r).toMatchObject({ exitCode: 2, counts: { needs_disposition: 4, written: 0 } });
    expect(await dump(TENANT)).toEqual(before);
  });

  it('--apply records a disposition per row; both checks read 0, money fields are unchanged, the other tenant is untouched', async () => {
    const otherBefore = await dump(OTHER);
    const money = (rows: Record<string, unknown>[]) => rows.map((r) => [r.entityKey, r.balance, r.totalPaid, r.amount, r.paidAt, r.status]);
    const before = money(await dump(TENANT));
    const r = await run(doc, args({ apply: true, dispositions: 'file' }), () => undefined, () => file);
    expect(r).toMatchObject({ exitCode: 0, counts: { written: 4 } });

    const checks = reconcileRows(await loadRows(doc, TABLE, TENANT)).map((v) => v.check);
    expect(checks.filter((c) => c === 'ACCOUNT_SCHOOL_MISMATCH' || c === 'PAID_AT_INVALID')).toEqual([]);
    expect(money(await dump(TENANT))).toEqual(before);
    await assertBooks({ doc, table: TABLE, tenantId: TENANT, schoolId: S1, studentId: 'stu-907' });
    expect(await dump(OTHER)).toEqual(otherBefore);

    const lines: string[] = [];
    await runReconciliation(TENANT, { doc, table: TABLE, budget: { maxItems: 1000, deadline: Date.now() + 60_000 }, write: (l) => lines.push(l) });
    const counts = Object.fromEntries(lines.map((l) => JSON.parse(l)).filter((l) => l.Check).map((l) => [l.Check, l.FinanceReconciliationViolations]));
    expect(counts).toMatchObject({ ACCOUNT_SCHOOL_MISMATCH: 0, PAID_AT_INVALID: 0 });
  });

  it('a second run has nothing left to decide, and the same file is refused', async () => {
    expect((await run(doc, args(), () => undefined)).exitCode).toBe(0);
    const again = await run(doc, args({ apply: true, dispositions: 'file' }), () => undefined, () => file);
    expect(again.counts).toMatchObject({ refused: 4, written: 0 });
  });
});
