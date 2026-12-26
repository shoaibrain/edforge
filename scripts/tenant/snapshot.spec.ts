import { checkManifest, chunk, extraKeys, keyOf, parseArgs, parseSnapshotLines, restorePlan } from './snapshot';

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

  it('refuses an export that is not confirmed quiet', () => {
    expect(() => parseArgs(['export', '--tenant', 't1', '--tables', 'x', '--out', '/d'])).toThrow(/confirm-quiet/);
    expect(parseArgs(['export', '--tenant', 't1', '--tables', 'x', '--out', '/d', '--confirm-quiet']).confirmQuiet).toBe(true);
  });

  it('refuses a flag whose value is missing and a bucket without its owner', () => {
    expect(() => parseArgs(['import', '--tenant', '--tables', 'x', '--in', '/d'])).toThrow(/--tenant needs a value/);
    expect(() => parseArgs(['export', '--tenant', 't1', '--tables', 'x', '--out', '/d', '--confirm-quiet', '--bucket', 'b'])).toThrow(/bucket-owner/);
  });

  it('allows --delete-extra only with import --execute', () => {
    const base = ['import', '--tenant', 't1', '--tables', 'x', '--in', '/d'];
    expect(() => parseArgs([...base, '--delete-extra'])).toThrow();
    expect(parseArgs([...base, '--execute', '--delete-extra']).deleteExtra).toBe(true);
  });

  it('refuses a manifest for another tenant or with a different count', () => {
    expect(() => checkManifest({ tenantId: 't2', counts: { x: 1 } }, 't1', { x: 1 })).toThrow(/not t1/);
    expect(() => checkManifest({ tenantId: 't1', counts: { x: 2 } }, 't1', { x: 1 })).toThrow(/counts 2/);
    expect(() => checkManifest({ tenantId: 't1', counts: { x: 1 } }, 't1', { x: 1 })).not.toThrow();
  });

  it('lists rows in the table that the snapshot does not hold', () => {
    const item = (k: string) => ({ tenantId: { S: 't1' }, entityKey: { S: k } });
    expect(extraKeys(['t1|a', 't1|b', 't1|new'], [item('a'), item('b')])).toEqual(['t1|new']);
    expect(keyOf(item('a'))).toBe('t1|a');
  });

  it('never restores a stored attendance day, and removes the ones in the table', () => {
    const item = (key: string) => ({ tenantId: { S: 't1' }, entityKey: { S: key } });
    const row = item('SCH_ATTEND#2026-09-01#a');
    const sheet = item('ATTDAYSHEET#s#2026-09-01');
    const added = item('SCH_ATTEND#2026-09-02#b');
    expect(restorePlan([row, sheet], [row, sheet, added], [])).toEqual({ write: [row], remove: [sheet] });
    expect(restorePlan([row], [sheet, added], [keyOf(added)])).toEqual({ write: [row], remove: [sheet, added] });
  });
});
