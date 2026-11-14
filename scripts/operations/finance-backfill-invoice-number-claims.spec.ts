import { PutCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import {
  BACKFILL_ACTOR,
  buildClaimPut,
  claimCsv,
  claimOne,
  findingsCsv,
  loadRows,
  parseArgs,
  planClaims,
  type ClaimRow,
} from './finance-backfill-invoice-number-claims';
import { reconcile, type InvoiceRow } from '../../server/lib/finance-reconciliation/reconcile';
import { claimKeyOf, findDuplicateInvoiceNumbers, type InvoiceNumberRow } from '../../server/lib/finance-reconciliation/predicates';
import { EntityKeyBuilder } from '../../server/application/microservices/finance/src/common/entities/base.entity';

const T = 'tenant-1';
const S = 'school-1';
const inv = (invoiceId: string, invoiceNumber: string | undefined, over: Partial<InvoiceNumberRow> = {}): InvoiceNumberRow => ({
  tenantId: T,
  invoiceId,
  invoiceNumber,
  schoolId: S,
  status: 'issued',
  createdAt: `2026-01-0${invoiceId.length}T00:00:00.000Z`,
  ...over,
});
const claim = (invoiceNumber: string, invoiceId?: string, schoolId = S): ClaimRow => ({
  tenantId: T,
  entityKey: EntityKeyBuilder.invoiceNumber(schoolId, invoiceNumber),
  invoiceId,
});

describe('claim keys', () => {
  it('match the service key builder', () => {
    expect(claimKeyOf(inv('a', 'INV-1'))).toBe(`INVOICE_NUMBER#${S}#INV-1`);
  });

  it('an invoice with no number has no claim', () => {
    expect(claimKeyOf(inv('a', undefined))).toBeUndefined();
  });
});

describe('findDuplicateInvoiceNumbers', () => {
  it('groups invoices sharing a number at one school, oldest first', () => {
    const groups = findDuplicateInvoiceNumbers([
      inv('bbb', 'INV-1'),
      inv('a', 'INV-1'),
      inv('cc', 'INV-2'),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ schoolId: S, invoiceNumber: 'INV-1' });
    expect(groups[0].invoices.map((i) => i.invoiceId)).toEqual(['a', 'bbb']);
  });

  it('the same number at another school, or in another tenant, is not a duplicate', () => {
    expect(
      findDuplicateInvoiceNumbers([
        inv('a', 'INV-1'),
        inv('b', 'INV-1', { schoolId: 'school-2' }),
        inv('c', 'INV-1', { tenantId: 'tenant-2' }),
      ]),
    ).toEqual([]);
  });

  it('counts deleted invoices: their numbers were printed', () => {
    expect(findDuplicateInvoiceNumbers([inv('a', 'INV-1'), inv('b', 'INV-1', { isActive: false })])).toHaveLength(1);
  });
});

describe('planClaims', () => {
  it('claims every unique unclaimed number, and counts the ones already claimed', () => {
    const plan = planClaims([inv('a', 'INV-1'), inv('b', 'INV-2'), inv('c', undefined)], [claim('INV-2', 'b')]);
    expect(plan.toClaim).toEqual([
      expect.objectContaining({ entityKey: `INVOICE_NUMBER#${S}#INV-1`, invoiceId: 'a', invoiceNumber: 'INV-1' }),
    ]);
    expect(plan.alreadyClaimed).toBe(1);
    expect(plan).toMatchObject({ duplicates: [], mismatches: [], orphans: [] });
  });

  it('claims no number that is duplicated; the group is reported for the owner', () => {
    const plan = planClaims([inv('a', 'INV-1'), inv('b', 'INV-1'), inv('c', 'INV-3')], []);
    expect(plan.toClaim.map((p) => p.invoiceId)).toEqual(['c']);
    expect(plan.duplicates).toHaveLength(1);
  });

  it('reports a claim naming the wrong invoice, and writes nothing over it', () => {
    const plan = planClaims([inv('a', 'INV-1')], [claim('INV-1', 'zzz')]);
    expect(plan.toClaim).toEqual([]);
    expect(plan.mismatches).toEqual([expect.objectContaining({ claimedInvoiceId: 'zzz', holder: expect.objectContaining({ invoiceId: 'a' }) })]);
  });

  it('lists a claim whose invoice does not exist as an orphan', () => {
    const plan = planClaims([inv('a', 'INV-1')], [claim('INV-1', 'a'), claim('INV-9', 'gone')]);
    expect(plan.orphans).toEqual([expect.objectContaining({ invoiceId: 'gone' })]);
    expect(plan.alreadyClaimed).toBe(1);
  });

  it('is empty once the planned claims exist', () => {
    const invoices = [inv('a', 'INV-1'), inv('b', 'INV-2')];
    const first = planClaims(invoices, []);
    const written = first.toClaim.map((p) => ({ tenantId: p.tenantId, entityKey: p.entityKey, invoiceId: p.invoiceId }));
    const second = planClaims(invoices, written);
    expect(second.toClaim).toEqual([]);
    expect(second.alreadyClaimed).toBe(2);
  });
});

describe('the write', () => {
  const [planned] = planClaims([inv('a', 'INV-1')], []).toClaim;

  it('puts the same row the service writes, only if the claim is still absent', () => {
    const input = buildClaimPut('tbl', planned, 'NOW');
    expect(input.Item).toEqual({
      tenantId: T,
      entityKey: `INVOICE_NUMBER#${S}#INV-1`,
      entityType: 'INVOICE_NUMBER',
      invoiceId: 'a',
      createdAt: planned.createdAt,
      createdBy: BACKFILL_ACTOR,
    });
    expect(input.ConditionExpression).toBe('attribute_not_exists(entityKey)');
  });

  it('uses the run time when the invoice has no createdAt', () => {
    expect(buildClaimPut('tbl', { ...planned, createdAt: undefined }, 'NOW').Item?.createdAt).toBe('NOW');
  });

  it('a claim written since the read is skipped; other errors stop the run', async () => {
    const ok = jest.fn().mockResolvedValue({});
    await expect(claimOne({ send: ok } as any, 'tbl', planned, 'NOW')).resolves.toBe('written');
    expect(ok.mock.calls[0][0]).toBeInstanceOf(PutCommand);

    const exists = jest.fn().mockRejectedValue(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }));
    await expect(claimOne({ send: exists } as any, 'tbl', planned, 'NOW')).resolves.toBe('skipped_exists');

    const boom = jest.fn().mockRejectedValue(new Error('throttled'));
    await expect(claimOne({ send: boom } as any, 'tbl', planned, 'NOW')).rejects.toThrow('throttled');
  });
});

describe('CSV', () => {
  it('lists every invoice in a duplicate group, the mismatches, and orphans as info', () => {
    const plan = planClaims(
      [inv('a', 'INV-1'), inv('bb', 'INV-1', { isActive: false, status: 'cancelled' }), inv('c', 'INV-2')],
      [claim('INV-2', 'x'), claim('INV-7', 'gone')],
    );
    const lines = findingsCsv(plan);
    expect(lines.filter((l) => l.startsWith('DUPLICATE_INVOICE_NUMBER,'))).toHaveLength(2);
    expect(lines.find((l) => l.includes(',bb,'))).toContain('cancelled, deleted');
    expect(lines.find((l) => l.startsWith('CLAIM_MISMATCH,'))).toContain('the claim names x');
    expect(lines.find((l) => l.startsWith('ORPHAN_CLAIM,'))).toMatch(/,info$/);
    expect(plan.toClaim).toEqual([]);
    expect(claimCsv({ tenantId: T, entityKey: 'k', schoolId: S, invoiceNumber: 'INV-3', invoiceId: 'd' }, 'would_write')).toBe(
      `CLAIM,${T},${S},INV-3,d,unique number with no claim,would_write`,
    );
  });
});

describe('parseArgs', () => {
  const base = ['--table', 'tbl', '--region', 'r'];

  it('is a dry run unless --apply is passed', () => {
    expect(parseArgs([...base, '--tenant', T])).toMatchObject({ apply: false, limit: Infinity });
    expect(parseArgs([...base, '--tenant', T, '--apply', '--limit', '10'])).toMatchObject({ apply: true, limit: 10 });
  });

  it('needs a tenant, or a deliberate --all-tenants, but not both', () => {
    expect(() => parseArgs(base)).toThrow(/--tenant/);
    expect(() => parseArgs([...base, '--tenant', T, '--all-tenants'])).toThrow(/not both/);
  });

  it('rejects a bad --limit', () => {
    expect(() => parseArgs([...base, '--tenant', T, '--limit', '-1'])).toThrow(/at least 1/);
    expect(() => parseArgs([...base, '--tenant', T, '--limit', '1.5'])).toThrow(/whole number/);
  });
});

describe('loadRows', () => {
  it('queries the tenant for invoices and claims, page by page, aliasing the reserved word status', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ Items: [{ ...inv('a', 'INV-1'), entityType: 'INVOICE' }], LastEvaluatedKey: { k: 1 } })
      .mockResolvedValueOnce({ Items: [{ ...claim('INV-1', 'a'), entityType: 'INVOICE_NUMBER' }] });
    const { invoices, claims } = await loadRows({ send } as any, { table: 'tbl', tenant: T });
    expect(invoices.map((i) => i.invoiceId)).toEqual(['a']);
    expect(claims.map((c) => c.invoiceId)).toEqual(['a']);
    const [first, second] = send.mock.calls.map((c) => c[0]);
    expect(first).toBeInstanceOf(QueryCommand);
    expect(first.input).toMatchObject({
      KeyConditionExpression: 'tenantId = :tenant',
      FilterExpression: 'entityType IN (:invoice, :claim)',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':tenant': T, ':invoice': 'INVOICE', ':claim': 'INVOICE_NUMBER' },
    });
    expect(first.input.ProjectionExpression).toContain('#status');
    expect(second.input.ExclusiveStartKey).toEqual({ k: 1 });
  });

  it('scans only for --all-tenants', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await loadRows({ send } as any, { table: 'tbl' });
    expect(send.mock.calls[0][0]).toBeInstanceOf(ScanCommand);
  });
});

describe('DUPLICATE_INVOICE_NUMBER in the reconciliation', () => {
  const row = (invoiceId: string, invoiceNumber: string, schoolId = S): InvoiceRow => ({
    tenantId: T,
    invoiceId,
    invoiceNumber,
    schoolId,
    studentId: `stu-${invoiceId}`,
    status: 'draft',
    grandTotal: 0,
    amountPaid: 0,
    amountDue: 0,
  });
  const dupes = (rows: InvoiceRow[]) => reconcile([], rows, []).filter((v) => v.check === 'DUPLICATE_INVOICE_NUMBER');

  it('lists each invoice of a shared number with the others it collides with', () => {
    const v = dupes([row('a', 'INV-1'), row('b', 'INV-1'), row('c', 'INV-2')]);
    expect(v.map((x) => [x.invoiceId, x.studentId, x.actual])).toEqual([
      ['a', 'stu-a', 2],
      ['b', 'stu-b', 2],
    ]);
    expect(v[0].detail).toContain('INV-1 is held by 2 invoices');
  });

  it('reports 0 when every number is unique per school', () => {
    expect(dupes([row('a', 'INV-1'), row('b', 'INV-1', 'school-2'), row('c', 'INV-2')])).toEqual([]);
  });
});
