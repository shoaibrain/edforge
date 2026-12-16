import { chunk, parseArgs, parseSnapshotLines } from './snapshot';

describe('tenant snapshot', () => {
  const line = (tenantId: string, entityKey: string) => JSON.stringify({ tenantId: { S: tenantId }, entityKey: { S: entityKey } });

  it('reads only lines of the named tenant', () => {
    const items = parseSnapshotLines(`${line('t1', 'a')}\n${line('t1', 'b')}\n`, 't1');
    expect(items).toHaveLength(2);
  });

  it('refuses a snapshot line from another tenant', () => {
    expect(() => parseSnapshotLines(`${line('t1', 'a')}\n${line('t2', 'b')}\n`, 't1')).toThrow(/line 2 is not tenant t1/);
  });

  it('requires the tenant, tables and directory, and defaults to a dry run', () => {
    expect(() => parseArgs(['export', '--tenant', 't1'])).toThrow();
    const a = parseArgs(['import', '--tenant', 't1', '--tables', 'x,y', '--in', '/tmp/s']);
    expect(a).toMatchObject({ mode: 'import', tables: ['x', 'y'], execute: false });
    expect(parseArgs(['import', '--tenant', 't1', '--tables', 'x', '--in', '/d', '--execute']).execute).toBe(true);
  });

  it('batches in groups of 25', () => {
    expect(chunk(Array.from({ length: 60 }, (_, i) => i), 25).map((c) => c.length)).toEqual([25, 25, 10]);
  });
});
