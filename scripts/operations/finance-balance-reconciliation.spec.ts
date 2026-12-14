/**
 * The reconciliation CLI: argument parsing and row loading. The checks are
 * specified in server/lib/finance-reconciliation/reconcile.spec.ts.
 *
 * Run via: `npm run test:scripts`
 */

import { applyAcknowledged, loadRows, parseAcknowledged, parseArgs } from './finance-balance-reconciliation';

describe('parseArgs', () => {
  const base = ['--table', 'edforge-finance-basic', '--region', 'ap-south-1'];

  it('takes an optional academics snapshot', () => {
    expect(parseArgs([...base, '--tenant', 't-1', '--student-schools', 'snap.json']).studentSchools).toBe('snap.json');
  });

  it('accepts a single tenant', () => {
    expect(parseArgs([...base, '--tenant', 't-1'])).toEqual({
      table: 'edforge-finance-basic',
      region: 'ap-south-1',
      tenant: 't-1',
      allTenants: false,
    });
  });

  it('accepts a deliberate all-tenants scan', () => {
    expect(parseArgs([...base, '--all-tenants'])).toMatchObject({ allTenants: true, tenant: undefined });
  });

  it('refuses to default to scanning the whole pooled table', () => {
    expect(() => parseArgs(base)).toThrow(/--tenant <id>, or --all-tenants/);
  });

  it('refuses both scopes at once', () => {
    expect(() => parseArgs([...base, '--tenant', 't-1', '--all-tenants'])).toThrow(/not both/);
  });

  it('requires table and region', () => {
    expect(() => parseArgs(['--region', 'x', '--tenant', 't'])).toThrow(/--table/);
    expect(() => parseArgs(['--table', 'x', '--tenant', 't'])).toThrow(/--region/);
  });

  it('rejects a flag with no value', () => {
    expect(() => parseArgs([...base, '--tenant'])).toThrow(/Missing value for --tenant/);
    expect(() => parseArgs([...base, '--tenant', '--all-tenants'])).toThrow(/Missing value/);
  });
});

// ============================================================================
// Loading — a reconciliation that reads one page reports clean on a fraction
// ============================================================================


describe('loadRows', () => {
  function fakeDoc(pages: Array<{ Items: Record<string, unknown>[]; LastEvaluatedKey?: Record<string, unknown> }>) {
    const sent: any[] = [];
    let i = 0;
    return {
      sent,
      doc: { send: jest.fn(async (cmd: any) => { sent.push(cmd); return pages[i++]; }) } as any,
    };
  }

  const args = { table: 'tbl', region: 'r', allTenants: false, tenant: 't-1' };

  it('follows LastEvaluatedKey to exhaustion', async () => {
    const { doc, sent } = fakeDoc([
      { Items: [{ entityType: 'BILLING_ACCOUNT', accountId: 'a1' }], LastEvaluatedKey: { k: 1 } },
      { Items: [{ entityType: 'INVOICE', invoiceId: 'i1' }], LastEvaluatedKey: { k: 2 } },
      { Items: [{ entityType: 'LEDGER_ENTRY', referenceId: 'i1' }] },
    ]);
    const rows = await loadRows(doc, args);
    expect(sent).toHaveLength(3);
    expect(sent[1].input.ExclusiveStartKey).toEqual({ k: 1 });
    expect(sent[2].input.ExclusiveStartKey).toEqual({ k: 2 });
    expect(rows.BILLING_ACCOUNT).toHaveLength(1);
    expect(rows.INVOICE).toHaveLength(1);
    expect(rows.LEDGER_ENTRY).toHaveLength(1);
  });

  it('keeps paging through empty pages — DynamoDB applies the filter after Limit', async () => {
    const { doc } = fakeDoc([
      { Items: [], LastEvaluatedKey: { k: 1 } },
      { Items: [], LastEvaluatedKey: { k: 2 } },
      { Items: [{ entityType: 'INVOICE', invoiceId: 'late' }] },
    ]);
    const rows = await loadRows(doc, args);
    expect(rows.INVOICE).toEqual([{ entityType: 'INVOICE', invoiceId: 'late' }]);
  });

  it('queries one tenant partition when scoped', async () => {
    const { doc, sent } = fakeDoc([{ Items: [] }]);
    await loadRows(doc, args);
    expect(sent[0].constructor.name).toBe('QueryCommand');
    expect(sent[0].input.KeyConditionExpression).toBe('tenantId = :tenant');
    expect(sent[0].input.ExpressionAttributeValues[':tenant']).toBe('t-1');
  });

  it('scans only when all tenants were asked for explicitly', async () => {
    const { doc, sent } = fakeDoc([{ Items: [] }]);
    await loadRows(doc, { ...args, tenant: undefined, allTenants: true });
    expect(sent[0].constructor.name).toBe('ScanCommand');
  });

  it('filters on exact entityType, so lookup rows are never mistaken for accounts', async () => {
    const { doc, sent } = fakeDoc([{ Items: [] }]);
    await loadRows(doc, args);
    expect(sent[0].input.FilterExpression).toMatch(/^entityType IN \(/);
    expect(Object.values(sent[0].input.ExpressionAttributeValues)).not.toContain('BILLING_ACCOUNT_LOOKUP');
  });

  it('ignores an unexpected entity type rather than crashing', async () => {
    const { doc } = fakeDoc([{ Items: [{ entityType: 'SOMETHING_ELSE' }, { entityType: 'CREDIT_NOTE' }] }]);
    const rows = await loadRows(doc, args);
    expect(rows.CREDIT_NOTE).toHaveLength(1);
  });
});

describe('acknowledged violations (#831)', () => {
  const v = (entryId: string | undefined, check = 'OPENING_REVISION_AS_CREDIT') =>
    ({ check, tenantId: 't', entryId, expected: 0, actual: 1, detail: '' }) as any;

  it('an acknowledged entry leaves the open list; a new one of the same check stays', () => {
    const known = parseAcknowledged('[{"check":"OPENING_REVISION_AS_CREDIT","entryId":"e1"}]');
    const { open, acknowledged } = applyAcknowledged([v('e1'), v('e2'), v(undefined), v('e1', 'BALANCE_MISMATCH')], known);
    expect(acknowledged.map((x: any) => x.entryId)).toEqual(['e1']);
    expect(open).toHaveLength(3);
  });

  it('refuses a malformed file', () => {
    expect(() => parseAcknowledged('{}')).toThrow(/JSON array/);
    expect(() => parseAcknowledged('[{"check":"X"}]')).toThrow(/entryId/);
  });

  it('parses the flag', () => {
    expect(parseArgs(['--table', 't', '--region', 'r', '--tenant', 'x', '--acknowledge', 'k.json']).acknowledge).toBe('k.json');
  });
});
