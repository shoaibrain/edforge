import { QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { agreementRowsByTenant } from '../../server/lib/finance-reconciliation/agreements';
import { loadRows, parseArgs, run } from './finance-agreements-report';

const base = ['--table', 't', '--region', 'r'];

describe('parseArgs', () => {
  it('is tenant- and school-scoped by default and read-only', () => {
    expect(() => parseArgs(base)).toThrow(/--tenant/);
    expect(() => parseArgs([...base, '--tenant', 'tn'])).toThrow(/--school/);
    expect(() => parseArgs([...base, '--tenant', 'tn', '--school', 's', '--apply'])).toThrow(/read-only/);
    expect(() => parseArgs([...base, '--tenant', 'tn', '--school', 's', '--all-schools'])).toThrow(/no --school/);
    expect(() => parseArgs([...base, '--all-tenants', '--tenant', 'tn'])).toThrow(/takes no --tenant/);
    expect(parseArgs([...base, '--tenant', 'tn', '--school', 's'])).toEqual({
      table: 't', region: 'r', scope: { kind: 'school', tenant: 'tn', school: 's' }, showIds: false,
    });
    expect(parseArgs([...base, '--tenant', 'tn', '--all-schools', '--show-ids']).scope).toEqual({ kind: 'tenant', tenant: 'tn' });
    expect(parseArgs([...base, '--all-tenants']).scope).toEqual({ kind: 'all-tenants' });
  });
});

describe('loadRows', () => {
  const doc = () => ({ send: jest.fn().mockResolvedValue({ Items: [] }) });

  it('a school run sends one Query per row type on that school\'s key prefix, and never a Scan', async () => {
    const d = doc();
    await loadRows(d, parseArgs([...base, '--tenant', 'tn', '--school', 's']));
    const commands = d.send.mock.calls.map(([c]) => c);
    expect(commands.every((c) => c instanceof QueryCommand)).toBe(true);
    expect(commands.map((c) => c.input.ExpressionAttributeValues[':p'])).toEqual([
      'AGREEMENT#s#', 'AGREEMENT_ACTIVE_LOCK#s#', 'INVOICE#s#', 'FEE_STRUCTURE#s#',
    ]);
    expect(commands.every((c) => c.input.ExpressionAttributeValues[':t'] === 'tn')).toBe(true);
  });

  it('--all-schools stays a Query on the tenant partition; only --all-tenants Scans', async () => {
    const t = doc();
    await loadRows(t, parseArgs([...base, '--tenant', 'tn', '--all-schools']));
    expect(t.send.mock.calls.every(([c]) => c instanceof QueryCommand)).toBe(true);
    expect(t.send.mock.calls[0][0].input.ExpressionAttributeValues[':p']).toBe('AGREEMENT#');
    const all = doc();
    await loadRows(all, parseArgs([...base, '--all-tenants']));
    expect(all.send.mock.calls.map(([c]) => c.constructor)).toEqual([ScanCommand]);
  });

  it('follows LastEvaluatedKey', async () => {
    const d = { send: jest.fn().mockResolvedValueOnce({ Items: [{ a: 1 }], LastEvaluatedKey: { k: 1 } }).mockResolvedValue({ Items: [{ a: 2 }] }) };
    const items = await loadRows(d, parseArgs([...base, '--tenant', 'tn', '--school', 's']));
    expect(d.send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({ k: 1 });
    expect(items).toHaveLength(5);
  });
});

describe('run', () => {
  const items = [
    { tenantId: 'tn', entityType: 'AGREEMENT', schoolId: 's', agreementId: 'ag-1', status: 'active', studentIds: ['st-1'], coveredFeeTypes: ['tuition'], effectiveFrom: '2083-07-23', effectiveTo: '2083-12-30' },
    { tenantId: 'tn', entityType: 'FEE_STRUCTURE', feeStructureId: 'fs-1', feeType: 'tuition' },
  ];

  it('prints counts only, unless --show-ids', async () => {
    const lines: string[] = [];
    const doc = { send: jest.fn().mockResolvedValueOnce({ Items: items }).mockResolvedValue({ Items: [] }) };
    const report = await run(doc, parseArgs([...base, '--tenant', 'tn', '--school', 's']), (l) => lines.push(l));
    expect(lines).toEqual([
      'check,count',
      'AGREEMENT_DATE_OUT_OF_RANGE,1',
      'AGREEMENT_NEVER_PRICED,1',
      'CATALOG_LINE_UNDER_AGREEMENT,0',
      'AGREEMENT_LOCK_ORPHANED,0',
      'schools,1',
      'agreements,1',
    ]);
    expect(lines.join('\n')).not.toContain('ag-1');
    expect(report.findings).toHaveLength(2);

    const withIds: string[] = [];
    const doc2 = { send: jest.fn().mockResolvedValueOnce({ Items: items }).mockResolvedValue({ Items: [] }) };
    await run(doc2, parseArgs([...base, '--tenant', 'tn', '--school', 's', '--show-ids']), (l) => withIds.push(l));
    expect(withIds.filter((l) => l.startsWith('finding,AGREEMENT'))).toHaveLength(2);
    expect(withIds.join('\n')).toContain('ag-1');
  });

  it('groups rows by tenant', () => {
    const byTenant = agreementRowsByTenant([...items, { ...items[0], tenantId: 'tn-2' }]);
    expect([...byTenant.keys()]).toEqual(['tn', 'tn-2']);
    expect(byTenant.get('tn')!.feeTypes.get('fs-1')).toBe('tuition');
  });
});
