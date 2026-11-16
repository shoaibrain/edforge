import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { AGREEMENT_CHECKS } from '../agreements';
import { CHECKS } from '../reconcile';
import { handler, loadTenantRows, runReconciliation, SOURCES, violationsEmf } from './handler';
import { TRUNCATED_METRIC, VIOLATIONS_METRIC } from '../metrics';

const T = 'tenant-1';
const budget = (over = {}) => ({ maxItems: 1000, deadline: Number.MAX_SAFE_INTEGER, ...over });

function fakeDoc(itemsByPrefix: Record<string, Record<string, unknown>[]> = {}) {
  const send = jest.fn(async (cmd: QueryCommand) => {
    const items = itemsByPrefix[cmd.input.ExpressionAttributeValues![':prefix'] as string] ?? [];
    return { Items: items, ScannedCount: items.length };
  });
  return { send } as unknown as { send: jest.Mock };
}

describe('loadTenantRows', () => {
  it('queries the tenant partition once per entity type, on its sort-key prefix, with an exact entityType filter: never a Scan', async () => {
    const doc = fakeDoc();
    await loadTenantRows(doc as any, 'tbl', T, budget());
    expect(doc.send).toHaveBeenCalledTimes(SOURCES.length);
    for (const [i, s] of SOURCES.entries()) {
      const cmd = doc.send.mock.calls[i][0];
      expect(cmd).toBeInstanceOf(QueryCommand);
      expect(cmd.input.KeyConditionExpression).toBe('tenantId = :tenant AND begins_with(entityKey, :prefix)');
      expect(cmd.input.ExpressionAttributeValues).toEqual({ ':tenant': T, ':prefix': s.prefix, ':type': s.entityType });
    }
  });

  it('follows LastEvaluatedKey', async () => {
    const pages = [{ Items: [{ a: 1 }], ScannedCount: 1, LastEvaluatedKey: { k: 1 } }, { Items: [{ a: 2 }], ScannedCount: 1 }];
    let i = 0;
    const send = jest.fn(async (cmd: QueryCommand) => (cmd.input.ExpressionAttributeValues![':prefix'] === 'BILLING_ACCOUNT#' ? pages[i++] : { Items: [] }));
    const r = await loadTenantRows({ send } as any, 'tbl', T, budget());
    expect(r.rows.BILLING_ACCOUNT).toHaveLength(2);
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({ k: 1 });
    expect(r.truncated).toBe(false);
  });

  it('stops at the item budget and at the deadline', async () => {
    const doc = fakeDoc({ 'BILLING_ACCOUNT#': [{}, {}, {}] });
    expect((await loadTenantRows(doc as any, 'tbl', T, budget({ maxItems: 3 }))).truncated).toBe(true);
    const late = await loadTenantRows(fakeDoc() as any, 'tbl', T, budget({ deadline: 5 }), () => 10);
    expect(late).toMatchObject({ truncated: true, itemsRead: 0 });
  });
});

describe('metrics', () => {
  it('one line per check, zeros included, by Check and in total', () => {
    const lines = violationsEmf([{ check: 'LEDGER_VS_BALANCE', tenantId: T, expected: 0, actual: 1, detail: '' }], T, 1).map((l) => JSON.parse(l));
    expect(lines).toHaveLength(CHECKS.length);
    for (const l of lines) {
      expect(l._aws.CloudWatchMetrics).toEqual([{ Namespace: 'EdForge/Finance', Dimensions: [['Check'], []], Metrics: [{ Name: VIOLATIONS_METRIC, Unit: 'Count' }] }]);
    }
    expect(lines.find((l) => l.Check === 'LEDGER_VS_BALANCE')[VIOLATIONS_METRIC]).toBe(1);
    expect(lines.filter((l) => l[VIOLATIONS_METRIC] === 0)).toHaveLength(CHECKS.length - 1);
  });

  it('a truncated read emits Truncated 1 and no violation counts', async () => {
    const lines: string[] = [];
    const r = await runReconciliation(T, { doc: fakeDoc({ 'BILLING_ACCOUNT#': [{}] }) as any, table: 'tbl', budget: budget({ maxItems: 1 }), write: (l) => lines.push(l) });
    expect(r).toMatchObject({ ran: false, reason: 'truncated' });
    const emf = lines.map((l) => JSON.parse(l)).filter((l) => l._aws);
    expect(emf).toHaveLength(1);
    expect(emf[0][TRUNCATED_METRIC]).toBe(1);
  });

  it('a complete run emits Truncated 0 and the check counts', async () => {
    const lines: string[] = [];
    const doc = fakeDoc({
      'BILLING_ACCOUNT#': [{ entityType: 'BILLING_ACCOUNT', tenantId: T, accountId: 'a', schoolId: 's', studentId: 'u', balance: 100 }],
    });
    const r = await runReconciliation(T, { doc: doc as any, table: 'tbl', budget: budget(), write: (l) => lines.push(l) });
    expect(r.ran).toBe(true);
    expect(r.byCheck).toMatchObject({ LEDGER_VS_BALANCE: 1, DOCUMENTS_VS_BALANCE: 1 });
    const emf = lines.map((l) => JSON.parse(l)).filter((l) => l._aws);
    expect(emf.filter((l) => TRUNCATED_METRIC in l).map((l) => l[TRUNCATED_METRIC])).toEqual([0]);
    expect(emf.filter((l) => VIOLATIONS_METRIC in l)).toHaveLength(CHECKS.length);
  });
});

describe('agreement checks', () => {
  const account = { entityType: 'BILLING_ACCOUNT', tenantId: T, accountId: 'a', schoolId: 's', studentId: 'u', balance: 0 };
  const run = async (items: Record<string, Record<string, unknown>[]>) => {
    const lines: string[] = [];
    const r = await runReconciliation(T, { doc: fakeDoc(items) as any, table: 'tbl', budget: budget(), write: (l) => lines.push(l) });
    const counts = Object.fromEntries(
      lines.map((l) => JSON.parse(l)).filter((l) => VIOLATIONS_METRIC in l).map((l) => [l.Check, l[VIOLATIONS_METRIC]]),
    );
    return { r, counts };
  };

  it('every agreement check has its own Check series', () => {
    for (const c of AGREEMENT_CHECKS) expect(CHECKS).toContain(c);
  });

  it('counts agreement findings under their check, and in the total', async () => {
    const { r, counts } = await run({
      'BILLING_ACCOUNT#': [account],
      'AGREEMENT#': [
        {
          entityType: 'AGREEMENT', tenantId: T, schoolId: 's', agreementId: 'ag-1', status: 'active',
          studentIds: ['u'], coveredFeeTypes: ['tuition'], effectiveFrom: '2082-01-01', effectiveTo: '2082-12-30',
        },
      ],
      'AGREEMENT_ACTIVE_LOCK#': [{ entityType: 'AGREEMENT_ACTIVE_LOCK', tenantId: T, schoolId: 's', studentId: 'u', agreementId: 'gone' }],
    });
    expect(r.byCheck).toEqual({ AGREEMENT_DATE_OUT_OF_RANGE: 1, AGREEMENT_NEVER_PRICED: 1, AGREEMENT_LOCK_ORPHANED: 1 });
    expect(r.violations).toBe(3);
    expect(counts).toMatchObject({ AGREEMENT_DATE_OUT_OF_RANGE: 1, AGREEMENT_NEVER_PRICED: 1, AGREEMENT_LOCK_ORPHANED: 1, CATALOG_LINE_UNDER_AGREEMENT: 0 });
  });

  it('reads catalog lines through the fee structures', async () => {
    const { r } = await run({
      'AGREEMENT#': [
        {
          entityType: 'AGREEMENT', tenantId: T, schoolId: 's', agreementId: 'ag-1', status: 'active',
          studentIds: ['u'], coveredFeeTypes: ['tuition'], effectiveFrom: '2026-04-01', effectiveTo: '2027-03-31',
        },
      ],
      'INVOICE#': [
        {
          entityType: 'INVOICE', tenantId: T, schoolId: 's', invoiceId: 'i-1', studentId: 'u', status: 'issued', issuedDate: '2026-05-01',
          agreementId: 'ag-1', lineItems: [{ feeStructureId: 'fs-1' }],
        },
      ],
      'FEE_STRUCTURE#': [{ entityType: 'FEE_STRUCTURE', tenantId: T, feeStructureId: 'fs-1', feeType: 'tuition' }],
    });
    expect(r.byCheck?.CATALOG_LINE_UNDER_AGREEMENT).toBe(1);
  });

  it('no agreement rows: the same findings as before, and zeros for the agreement checks', async () => {
    const { r, counts } = await run({ 'BILLING_ACCOUNT#': [{ ...account, balance: 100 }] });
    expect(r.byCheck).toEqual({ LEDGER_VS_BALANCE: 1, DOCUMENTS_VS_BALANCE: 1 });
    for (const c of AGREEMENT_CHECKS) expect(counts[c]).toBe(0);
  });
});

describe('handler', () => {
  it('refuses an event without a usable tenantId', async () => {
    await expect(handler({})).rejects.toThrow(/tenantId/);
    await expect(handler({ tenantId: 'a#b' })).rejects.toThrow(/tenantId/);
  });
});
