/**
 * FIN-9.3 — the scheduled reconciliation against a real local DynamoDB:
 * clean books publish 0 for every check, a seeded violation publishes 1 on its
 * check, another tenant's rows are never read, and a tenant over the item
 * budget is reported truncated rather than reconciled on a partial read.
 */
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { runReconciliation } from '../../../lib/finance-reconciliation/lambda/handler';
import { TRUNCATED_METRIC, VIOLATIONS_METRIC } from '../../../lib/finance-reconciliation/metrics';
import { CHECKS } from '../../../lib/finance-reconciliation/reconcile';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-scheduled-recon-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111903';
const OTHER = 'aaaaaaaa-1111-4111-8111-111111112903';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222903';
const STUDENT = 'stu-903';
const ACC = 'acct-903';

describe('scheduled finance reconciliation (real local DynamoDB)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;

  const put = (item: Record<string, unknown>) => doc.send(new PutCommand({ TableName: TABLE, Item: item }));

  /** Books as the service writes them: an issued invoice, its ledger debit, the account balance. */
  async function seedCleanBooks(tenantId: string) {
    await put({
      tenantId, entityKey: `BILLING_ACCOUNT#${SCHOOL}#${STUDENT}`, entityType: 'BILLING_ACCOUNT',
      accountId: ACC, schoolId: SCHOOL, studentId: STUDENT, balance: 4100, totalPaid: 0,
    });
    await put({ tenantId, entityKey: `ACCOUNT#${ACC}`, entityType: 'BILLING_ACCOUNT_LOOKUP', accountId: ACC, schoolId: SCHOOL, studentId: STUDENT });
    await put({
      tenantId, entityKey: `INVOICE#${SCHOOL}#inv-903`, entityType: 'INVOICE', invoiceId: 'inv-903', invoiceNumber: 'INV-0903',
      schoolId: SCHOOL, studentId: STUDENT, status: 'issued', grandTotal: 4100, amountPaid: 0, amountDue: 4100,
      billingPeriod: 'Shrawan 2082', billingPeriodKey: 'shrawan 2082',
    });
    await put({ tenantId, entityKey: `INVOICE_NUMBER#${SCHOOL}#INV-0903`, entityType: 'INVOICE_NUMBER', invoiceId: 'inv-903' });
    await put({
      tenantId, entityKey: `LEDGER#${ACC}#e-1`, entityType: 'LEDGER_ENTRY', entryId: 'e-1', studentAccountId: ACC,
      entryType: 'invoice', referenceId: 'inv-903', debit: 4100, credit: 0, date: '2026-11-01',
    });
  }

  function metrics(lines: string[]) {
    const parsed = lines.map((l) => JSON.parse(l)).filter((l) => l._aws);
    return {
      violations: Object.fromEntries(parsed.filter((l) => VIOLATIONS_METRIC in l).map((l) => [l.Check, l[VIOLATIONS_METRIC]])),
      truncated: parsed.filter((l) => TRUNCATED_METRIC in l).map((l) => l[TRUNCATED_METRIC]),
    };
  }

  const run = async (tenantId: string, maxItems = 10_000) => {
    const lines: string[] = [];
    const result = await runReconciliation(tenantId, {
      doc,
      table: TABLE,
      budget: { maxItems, deadline: Date.now() + 60_000 },
      write: (l) => lines.push(l),
    });
    return { result, ...metrics(lines) };
  };

  beforeAll(async () => {
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    await raw.send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [
          { AttributeName: 'tenantId', KeyType: 'HASH' },
          { AttributeName: 'entityKey', KeyType: 'RANGE' },
        ],
        AttributeDefinitions: [
          { AttributeName: 'tenantId', AttributeType: 'S' },
          { AttributeName: 'entityKey', AttributeType: 'S' },
        ],
      }),
    );
    doc = DynamoDBDocumentClient.from(raw);
    await seedCleanBooks(TENANT);
    await seedCleanBooks(OTHER);
  });

  afterAll(async () => {
    await raw.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => undefined);
    raw.destroy();
  });

  it('clean books publish 0 for every check and Truncated 0', async () => {
    const { result, violations, truncated } = await run(TENANT);
    expect(result).toMatchObject({ ran: true, violations: 0 });
    expect(Object.keys(violations).sort()).toEqual([...CHECKS].sort());
    expect(Object.values(violations).every((n) => n === 0)).toBe(true);
    expect(truncated).toEqual([0]);
  });

  it('reads only the five entity types of one tenant: lookup and claim rows are not read as accounts or invoices', async () => {
    const { result } = await run(TENANT);
    expect(result.itemsRead).toBe(3);
  });

  it("a seeded violation publishes 1 on its check, and the other tenant's books stay clean", async () => {
    await put({
      tenantId: OTHER, entityKey: `LEDGER#${ACC}#e-2`, entityType: 'LEDGER_ENTRY', entryId: 'e-2', studentAccountId: ACC,
      entryType: 'payment', referenceId: 'pay-x', debit: 0, credit: 500, date: '2026-11-02',
    });
    const other = await run(OTHER);
    expect(other.result.ran).toBe(true);
    expect(other.violations.LEDGER_VS_BALANCE).toBe(1);
    expect(other.result.violations).toBeGreaterThan(0);

    const mine = await run(TENANT);
    expect(mine.result.violations).toBe(0);
  });

  it('a tenant over the item budget is reported truncated and is not reconciled', async () => {
    const { result, violations, truncated } = await run(TENANT, 2);
    expect(result).toMatchObject({ ran: false, reason: 'truncated' });
    expect(violations).toEqual({});
    expect(truncated).toEqual([1]);
  });
});
