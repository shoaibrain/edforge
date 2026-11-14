import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ageInDays, CSV_HEADER, parseArgs, readInvoices, run, summarise } from './finance-draft-invoice-report';

const T = 'tenant-1';
const inv = (invoiceId: string, schoolId: string, status: string, createdAt?: string, over: Record<string, unknown> = {}) =>
  ({ invoiceId, schoolId, status, createdAt, grandTotal: 1000, academicYear: '2082', ...over });

describe('parseArgs', () => {
  const base = ['--table', 't', '--region', 'r'];
  it('is tenant-scoped, read-only, and dates by --as-of', () => {
    expect(() => parseArgs(base)).toThrow(/--tenant/);
    expect(() => parseArgs([...base, '--all-tenants'])).toThrow(/no --all-tenants/);
    expect(() => parseArgs([...base, '--tenant', T, '--apply'])).toThrow(/read-only/);
    expect(() => parseArgs([...base, '--tenant', T, '--as-of', '14/11/2026'])).toThrow(/YYYY-MM-DD/);
    expect(parseArgs([...base, '--tenant', T], () => '2026-11-14')).toEqual({ table: 't', region: 'r', tenant: T, asOf: '2026-11-14' });
  });
});

describe('ageInDays', () => {
  it('counts whole days from createdAt to the end of the as-of day; unknown when missing or bad', () => {
    expect(ageInDays('2026-11-14T08:00:00.000Z', '2026-11-14')).toBe(0);
    expect(ageInDays('2026-10-15T00:00:00.000Z', '2026-11-14')).toBe(30);
    expect(ageInDays(undefined, '2026-11-14')).toBeUndefined();
    expect(ageInDays('garbage', '2026-11-14')).toBeUndefined();
  });
});

describe('summarise', () => {
  it('per school: drafts by age bucket, oldest, agreement drafts, amount and academic year; other statuses only count as invoices', () => {
    const [a, b] = summarise([
      inv('1', 'A', 'draft', '2026-11-10T00:00:00.000Z'),
      inv('2', 'A', 'draft', '2026-08-01T00:00:00.000Z', { agreementChainId: 'c' }),
      inv('3', 'A', 'draft', '2025-01-01T00:00:00.000Z', { academicYear: '2081' }),
      inv('4', 'A', 'draft', undefined, { academicYear: undefined }),
      inv('5', 'A', 'issued', '2026-01-01T00:00:00.000Z'),
      inv('6', 'B', 'draft', '2026-11-01T00:00:00.000Z'),
    ], '2026-11-14');
    expect(a).toEqual({
      schoolId: 'A', invoices: 5, drafts: 4,
      buckets: { age_0_30: 1, age_31_90: 0, age_91_180: 1, age_181_365: 0, age_over_365: 1, age_unknown: 1 },
      oldestCreatedAt: '2025-01-01T00:00:00.000Z', agreementDrafts: 1, draftTotal: 4000,
      byAcademicYear: { '2082': 2, '2081': 1, unknown: 1 },
    });
    expect(b.drafts).toBe(1);
  });
});

describe('run', () => {
  it('queries the tenant INVOICE# prefix only, writes nothing, and prints one row per school plus TOTAL', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [inv('1', 'A', 'draft', '2026-11-10T00:00:00.000Z'), inv('2', 'B', 'paid', '2026-11-10T00:00:00.000Z')] });
    const lines: string[] = [];
    const t = await run({ send } as any, { table: 'tbl', region: 'r', tenant: T, asOf: '2026-11-14' }, (l) => lines.push(l));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBeInstanceOf(QueryCommand);
    expect(send.mock.calls[0][0].input).toMatchObject({ KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', FilterExpression: 'entityType = :invoice' });
    expect(lines[0]).toBe(CSV_HEADER);
    expect(lines.slice(1)).toEqual([
      'A,1,1,100%,1,0,0,0,0,0,2026-11-10T00:00:00.000Z,0,1000,2082:1',
      'B,1,0,0%,0,0,0,0,0,0,,0,0,',
      'TOTAL,2,1,50%,1,0,0,0,0,0,2026-11-10T00:00:00.000Z,0,1000,2082:1',
    ]);
    expect(t.drafts).toBe(1);
  });

  it('follows LastEvaluatedKey', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [inv('1', 'A', 'draft')], LastEvaluatedKey: { k: 1 } })
      .mockResolvedValueOnce({ Items: [inv('2', 'A', 'draft')] });
    expect(await readInvoices({ send } as any, 'tbl', T)).toHaveLength(2);
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({ k: 1 });
  });
});
