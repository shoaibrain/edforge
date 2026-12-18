import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { assertResettable, assertSeedMatches, DEFAULT_TABLES, loadSeed, parseArgs, planTable, Refusal, reset, type Args, type Deps } from './demo-reset';

type Item = Record<string, AttributeValue>;
const row = (entityKey: string, extra: Item = {}): Item => ({ tenantId: { S: 't1' }, entityKey: { S: entityKey }, ...extra });
const meta = (name: string, tag?: string): Item => row('METADATA', { name: { S: name }, ...(tag ? { tenantTag: { S: tag } } : {}) });
const [ID, AC, FI] = DEFAULT_TABLES;

describe('demo tenant reset (#1979)', () => {
  describe('guard', () => {
    it('refuses a tenant with no METADATA row', () => {
      expect(() => assertResettable(undefined, 'Demo')).toThrow(/no identity METADATA row/);
    });

    it('refuses an untagged tenant, which counts as production', () => {
      expect(() => assertResettable({ name: 'Demo' }, 'Demo')).toThrow(/no tenantTag/);
    });

    it.each(['production', 'internal', 'internalx-dev', 'demo', 'INTERNAL-DEV', 'internal-'])('refuses tenantTag %s', (tag) => {
      expect(() => assertResettable({ name: 'Demo', tenantTag: tag }, 'Demo')).toThrow(Refusal);
    });

    it('refuses when the typed name is not the stored name exactly', () => {
      expect(() => assertResettable({ name: 'Demo School', tenantTag: 'internal-dev' }, 'demo school')).toThrow(/confirm-name/);
      expect(() => assertResettable({ tenantTag: 'internal-dev' }, '')).toThrow(/confirm-name/);
    });

    it('accepts an internal tenant whose name was typed', () => {
      expect(() => assertResettable({ name: 'Demo School', tenantTag: 'internal-dev' }, 'Demo School')).not.toThrow();
      expect(() => assertResettable({ name: 'Demo School', tenantTag: 'internal-demo' }, 'Demo School')).not.toThrow();
    });

    it('refuses a seed whose METADATA is missing or names another tag', () => {
      expect(() => assertSeedMatches([row('SCHOOL#1')], { name: 'Demo', tenantTag: 'internal-dev' })).toThrow(/no METADATA/);
      expect(() => assertSeedMatches([meta('Demo', 'production')], { name: 'Demo', tenantTag: 'internal-dev' })).toThrow(/differs/);
      expect(() => assertSeedMatches([meta('Demo', 'internal-dev')], { name: 'Demo', tenantTag: 'internal-dev' })).not.toThrow();
    });
  });

  describe('arguments', () => {
    it('needs the tenant, the typed name and the seed, and defaults to a dry run on the three service tables', () => {
      expect(() => parseArgs(['--tenant', 't1', '--seed', '/s'])).toThrow(/usage/);
      expect(parseArgs(['--tenant', 't1', '--confirm-name', 'Demo', '--seed', '/s'])).toEqual({
        tenantId: 't1', confirmName: 'Demo', seedDir: '/s', tables: DEFAULT_TABLES, execute: false,
      });
      expect(parseArgs(['--tenant', 't1', '--confirm-name', 'Demo', '--seed', '/s', '--execute']).execute).toBe(true);
    });

    it('refuses a table list without the identity table', () => {
      expect(() => parseArgs(['--tenant', 't1', '--confirm-name', 'D', '--seed', '/s', '--tables', AC])).toThrow(/identity/);
    });
  });

  describe('plan', () => {
    it('deletes rows the seed does not hold, but never METADATA or SETTINGS rows', () => {
      const plan = planTable(ID, [meta('Demo', 'internal-dev'), row('SCHOOL#1')], [row('METADATA'), row('SETTINGS#WORKSPACE'), row('SCHOOL#1'), row('SCHOOL#2')]);
      expect(plan.write).toHaveLength(2);
      expect(plan.remove.map((k) => k.entityKey.S)).toEqual(['SCHOOL#2']);
    });
  });

  describe('seed files', () => {
    const write = (files: Record<string, string>) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-seed-'));
      for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
      return dir;
    };
    const jsonl = (items: Item[]) => items.map((i) => JSON.stringify(i)).join('\n') + '\n';

    it('loads a seed whose manifest matches its files', () => {
      const dir = write({
        'manifest.json': JSON.stringify({ tenantId: 't1', counts: { [ID]: 1, [AC]: 0, [FI]: 0 } }),
        [`${ID}.jsonl`]: jsonl([meta('Demo', 'internal-dev')]), [`${AC}.jsonl`]: '', [`${FI}.jsonl`]: '',
      });
      expect(loadSeed(dir, 't1', DEFAULT_TABLES)[ID]).toHaveLength(1);
    });

    it("refuses another tenant's seed", () => {
      const dir = write({
        'manifest.json': JSON.stringify({ tenantId: 't2', counts: { [ID]: 0, [AC]: 0, [FI]: 0 } }),
        [`${ID}.jsonl`]: '', [`${AC}.jsonl`]: '', [`${FI}.jsonl`]: '',
      });
      expect(() => loadSeed(dir, 't1', DEFAULT_TABLES)).toThrow(/manifest is for tenant t2/);
    });
  });

  describe('run', () => {
    const args = (execute: boolean): Args => ({ tenantId: 't1', confirmName: 'Demo', seedDir: '/s', tables: DEFAULT_TABLES, execute });
    const seed = { [ID]: [meta('Demo', 'internal-dev'), row('SCHOOL#1')], [AC]: [row('STUDENT#1')], [FI]: [] as Item[] };

    function deps(metadata: Item | undefined, current: Record<string, Item[]>, after?: Item): Deps & { writes: string[] } {
      const writes: string[] = [];
      let reads = 0;
      return {
        writes,
        readMetadata: async () => (reads++ === 0 || after === undefined ? metadata : after),
        currentKeys: async (table) => current[table] ?? [],
        importItems: async (table, items) => { writes.push(`put ${table} ${items.length}`); },
        deleteKeys: async (table, keys) => { writes.push(`delete ${table} ${keys.map((k) => k.entityKey.S).join(',')}`); },
        log: () => undefined,
      };
    }

    it('writes nothing on a dry run', async () => {
      const d = deps(meta('Demo', 'internal-dev'), { [AC]: [row('STUDENT#1'), row('STUDENT#9')] });
      const plans = await reset(args(false), seed, d);
      expect(d.writes).toEqual([]);
      expect(plans.find((p) => p.table === AC)!.remove.map((k) => k.entityKey.S)).toEqual(['STUDENT#9']);
    });

    it('restores the seed and deletes the extra rows with --execute', async () => {
      const d = deps(meta('Demo', 'internal-dev'), { [AC]: [row('STUDENT#1'), row('STUDENT#9')], [FI]: [row('INVOICE#1')] });
      await reset(args(true), seed, d);
      expect(d.writes).toEqual([`put ${ID} 2`, `put ${AC} 1`, `delete ${AC} STUDENT#9`, `put ${FI} 0`, `delete ${FI} INVOICE#1`]);
    });

    it('refuses a production tenant before reading any table', async () => {
      const d = deps(meta('Demo', 'production'), {});
      d.currentKeys = jest.fn();
      await expect(reset(args(true), seed, d)).rejects.toThrow(/only internal-\* tenants reset/);
      expect(d.currentKeys).not.toHaveBeenCalled();
      expect(d.writes).toEqual([]);
    });

    it('writes nothing when the tag changed between the plan and the first write', async () => {
      const d = deps(meta('Demo', 'internal-dev'), {}, meta('Demo', 'production'));
      await expect(reset(args(true), seed, d)).rejects.toThrow(Refusal);
      expect(d.writes).toEqual([]);
    });
  });
});
