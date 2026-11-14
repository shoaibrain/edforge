import { QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  applyOne,
  buildUpdate,
  parseArgs,
  planBackfill,
  readInvoices,
  toCsv,
  type InvoicePeriodRow,
} from './finance-backfill-billing-period-key';
import { reconcile, type InvoiceRow } from '../../server/lib/finance-reconciliation/reconcile';
import { expectedBillingPeriodKey, needsBillingPeriodKey } from '../../server/lib/finance-reconciliation/predicates';
import { normaliseBillingPeriod } from '../../server/application/microservices/finance/src/common/utils/billing-period';

const T = 'tenant-1';
const row = (over: Partial<InvoicePeriodRow> = {}): InvoicePeriodRow => ({
  tenantId: T,
  entityKey: 'INVOICE#school-1#inv-1',
  invoiceId: 'inv-1',
  invoiceNumber: 'INV-001',
  schoolId: 'school-1',
  ...over,
});

describe('which rows need a key', () => {
  it('a label with no key needs one, computed by the service normaliser', () => {
    const r = row({ billingPeriod: ' Computer Lab -  Shrawan २०८२ ' });
    expect(needsBillingPeriodKey(r)).toBe(true);
    expect(expectedBillingPeriodKey(r)).toBe('computer lab-shrawan 2082');
    expect(expectedBillingPeriodKey(r)).toBe(normaliseBillingPeriod(r.billingPeriod as string));
  });

  it('a row that already stores a key does not', () => {
    expect(needsBillingPeriodKey(row({ billingPeriod: 'Shrawan 2082', billingPeriodKey: 'shrawan 2082' }))).toBe(false);
  });

  it('an empty stored key is treated as missing', () => {
    expect(needsBillingPeriodKey(row({ billingPeriod: 'Shrawan 2082', billingPeriodKey: '' }))).toBe(true);
  });

  it.each([
    ['no label', {}],
    ['a blank label', { billingPeriod: '   ' }],
    ['a non-string label', { billingPeriod: 2082 }],
  ])('%s needs nothing (there is nothing to key)', (_name, over) => {
    expect(needsBillingPeriodKey(row(over))).toBe(false);
  });
});

describe('planBackfill', () => {
  it('plans only the rows that need a key, with the label it was computed from', () => {
    const plan = planBackfill([
      row({ entityKey: 'a', invoiceId: 'a', billingPeriod: 'Baisakh 2082 ' }),
      row({ entityKey: 'b', invoiceId: 'b', billingPeriod: 'Baisakh 2082', billingPeriodKey: 'baisakh 2082' }),
      row({ entityKey: 'c', invoiceId: 'c' }),
    ]);
    expect(plan).toEqual([
      expect.objectContaining({ entityKey: 'a', billingPeriod: 'Baisakh 2082 ', billingPeriodKey: 'baisakh 2082' }),
    ]);
  });
});

describe('the write', () => {
  const planned = planBackfill([row({ billingPeriod: 'Jestha 2082' })])[0];

  it('sets only the key, conditional on the key being absent and the label unchanged', () => {
    const input = buildUpdate('tbl', planned);
    expect(input.Key).toEqual({ tenantId: T, entityKey: 'INVOICE#school-1#inv-1' });
    expect(input.UpdateExpression).toBe('SET billingPeriodKey = :key');
    expect(input.ConditionExpression).toContain('billingPeriod = :label');
    expect(input.ConditionExpression).toContain('attribute_not_exists(billingPeriodKey)');
    expect(input.ConditionExpression).toContain('entityType = :invoice');
    expect(input.ExpressionAttributeValues).toMatchObject({ ':key': 'jestha 2082', ':label': 'Jestha 2082' });
    expect(input.UpdateExpression).not.toMatch(/version|updatedAt/);
  });

  it('reports written on success', async () => {
    const send = jest.fn().mockResolvedValue({});
    await expect(applyOne({ send } as any, 'tbl', planned)).resolves.toBe('written');
    expect(send.mock.calls[0][0]).toBeInstanceOf(UpdateCommand);
  });

  it('a row filled or changed since it was read is skipped, not overwritten', async () => {
    const send = jest.fn().mockRejectedValue(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }));
    await expect(applyOne({ send } as any, 'tbl', planned)).resolves.toBe('skipped_changed');
  });

  it('any other error stops the run', async () => {
    const send = jest.fn().mockRejectedValue(Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }));
    await expect(applyOne({ send } as any, 'tbl', planned)).rejects.toThrow('throttled');
  });

  it('quotes labels that hold a comma in the CSV', () => {
    const p = planBackfill([row({ billingPeriod: 'Shrawan, 2082' })])[0];
    expect(toCsv(p, 'would_write')).toBe('tenant-1,inv-1,INV-001,school-1,"Shrawan, 2082","shrawan, 2082",would_write');
  });
});

describe('parseArgs', () => {
  const base = ['--table', 'tbl', '--region', 'r'];

  it('is a dry run unless --apply is passed', () => {
    expect(parseArgs([...base, '--tenant', T])).toMatchObject({ apply: false, tenant: T, limit: Infinity });
    expect(parseArgs([...base, '--tenant', T, '--apply'])).toMatchObject({ apply: true });
  });

  it('needs a tenant, or a deliberate --all-tenants, but not both', () => {
    expect(() => parseArgs(base)).toThrow(/--tenant/);
    expect(() => parseArgs([...base, '--tenant', T, '--all-tenants'])).toThrow(/not both/);
    expect(parseArgs([...base, '--all-tenants'])).toMatchObject({ allTenants: true, tenant: undefined });
  });

  it('requires table and region', () => {
    expect(() => parseArgs(['--region', 'r', '--tenant', T])).toThrow(/--table/);
    expect(() => parseArgs(['--table', 'tbl', '--tenant', T])).toThrow(/--region/);
  });

  it('takes a positive whole --limit', () => {
    expect(parseArgs([...base, '--tenant', T, '--limit', '25']).limit).toBe(25);
    expect(() => parseArgs([...base, '--tenant', T, '--limit', 'abc'])).toThrow(/whole number/);
    expect(() => parseArgs([...base, '--tenant', T, '--limit', '0'])).toThrow(/at least 1/);
  });
});

describe('readInvoices', () => {
  it('queries the tenant partition page by page, matching INVOICE rows exactly', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ Items: [row({ invoiceId: 'a' })], LastEvaluatedKey: { k: 1 } })
      .mockResolvedValueOnce({ Items: [row({ invoiceId: 'b' })] });
    const out: InvoicePeriodRow[] = [];
    for await (const r of readInvoices({ send } as any, { table: 'tbl', tenant: T })) out.push(r);
    expect(out.map((r) => r.invoiceId)).toEqual(['a', 'b']);
    const [first, second] = send.mock.calls.map((c) => c[0]);
    expect(first).toBeInstanceOf(QueryCommand);
    expect(first.input).toMatchObject({
      KeyConditionExpression: 'tenantId = :tenant',
      FilterExpression: 'entityType = :invoice',
      ExpressionAttributeValues: { ':tenant': T, ':invoice': 'INVOICE' },
    });
    expect(second.input.ExclusiveStartKey).toEqual({ k: 1 });
  });

  it('scans only when no tenant is given (--all-tenants)', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    for await (const _ of readInvoices({ send } as any, { table: 'tbl' })) void _;
    expect(send.mock.calls[0][0]).toBeInstanceOf(ScanCommand);
  });
});

describe('BILLING_PERIOD_KEY_MISSING', () => {
  const invoice = (over: Partial<InvoiceRow> = {}): InvoiceRow => ({
    tenantId: T,
    invoiceId: 'inv-1',
    invoiceNumber: 'INV-001',
    schoolId: 'school-1',
    studentId: 'stu-1',
    status: 'draft',
    grandTotal: 100,
    amountPaid: 0,
    amountDue: 100,
    ...over,
  });
  const missing = (invoices: InvoiceRow[]) =>
    reconcile([], invoices, []).filter((v) => v.check === 'BILLING_PERIOD_KEY_MISSING');

  it('names an invoice with a label and no key, and the key it should hold', () => {
    const v = missing([invoice({ billingPeriod: 'Shrawan २०८२' })]);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ invoiceId: 'inv-1', schoolId: 'school-1', studentId: 'stu-1' });
    expect(v[0].detail).toContain('"shrawan 2082"');
  });

  it('is silent for keyed rows and rows with no label', () => {
    expect(missing([invoice({ billingPeriod: 'Shrawan 2082', billingPeriodKey: 'shrawan 2082' }), invoice()])).toEqual([]);
  });

  it('reports 0 once the backfill has filled what it planned', () => {
    const rows: InvoiceRow[] = [
      invoice({ invoiceId: 'a', billingPeriod: 'Ashadh 2082' }),
      invoice({ invoiceId: 'b', billingPeriod: ' ASHADH  2082' }),
      invoice({ invoiceId: 'c' }),
    ];
    expect(missing(rows)).toHaveLength(2);
    const plan = planBackfill(rows.map((r) => ({ ...r, entityKey: r.invoiceId })));
    const filled = rows.map((r) => {
      const p = plan.find((x) => x.entityKey === r.invoiceId);
      return p ? { ...r, billingPeriodKey: p.billingPeriodKey } : r;
    });
    expect(missing(filled)).toEqual([]);
    expect(planBackfill(filled.map((r) => ({ ...r, entityKey: r.invoiceId })))).toEqual([]);
  });
});
