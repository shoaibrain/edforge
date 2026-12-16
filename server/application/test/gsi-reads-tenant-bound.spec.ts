/**
 * Lookups on GSIs whose partition key has no tenant segment must still stay in
 * one tenant (edforge#1971; findings F1, F2, F4 of
 * docs/alpha-launch/gsi-tenant-isolation-audit.md).
 *
 * - An `EMAIL#` read can hold one row per tenant, so every `queryGSI` on an
 *   email key names the caller's tenant, in the sort key or a filter.
 * - GSI8, GSI9, GSI10 and GSI13 keys carry no tenant, so every `queryGSI` on
 *   them names the tenant too, unless it is listed with the reason it cannot
 *   cross tenants.
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..', 'microservices');
const NO_TENANT_INDEXES = ['GSI8', 'GSI9', 'GSI10', 'GSI13'];

/** `file | index` read without a tenant in the call, and why that is safe. */
export const ALLOWED: Record<string, string> = {
  'identity/src/schools/schools.service.ts | GSI8':
    'create-time check that an IEMIS school code is unused by any tenant; returns only whether a row exists and the caller is told nothing about the other tenant',
  'identity/src/calendar-blocks/calendar-block.service.ts | GSI9':
    'blockId comes from a block row already read with the caller tenant-scoped client, so the child dates are that tenant\'s',
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules') sourceFiles(full, out);
    } else if (full.endsWith('.ts') && !/\.(spec|integration\.spec|e2e\.spec)\.ts$/.test(full)) out.push(full);
  }
  return out;
}

/** Text of each `queryGSI(...)` call, up to its matching close parenthesis. */
export function queryCalls(text: string): string[] {
  const calls: string[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf('queryGSI', from);
    if (at < 0) return calls;
    const open = text.indexOf('(', at);
    let depth = 0;
    let end = open;
    for (; end < text.length; end++) {
      if (text[end] === '(') depth++;
      else if (text[end] === ')' && --depth === 0) break;
    }
    calls.push(text.slice(at, end + 1));
    from = end;
  }
}

export function untenantedReads(file: string, text: string): string[] {
  const hits: string[] = [];
  for (const call of queryCalls(text)) {
    const args = call.replace(/^queryGSI\s*<[\s\S]*?>\s*\(/, 'queryGSI(');
    const names = /tenantId|TENANT#/.test(args);
    if (call.includes('emailLookup(') && !names) hits.push(`${file} | email lookup`);
    for (const index of NO_TENANT_INDEXES) {
      if (new RegExp(`['"]${index}['"]`).test(call) && !names) hits.push(`${file} | ${index}`);
    }
  }
  return hits;
}

describe('GSI reads on keys with no tenant segment name the tenant (F1, F2, F4)', () => {
  const files = sourceFiles(ROOT);
  const hits = files.flatMap((f) => untenantedReads(path.relative(ROOT, f), fs.readFileSync(f, 'utf8')));

  it('finds the services (guards against an empty scan)', () => {
    expect(files.length).toBeGreaterThan(500);
  });

  it('every such read is tenant-bound or listed with a reason', () => {
    expect(hits.filter((h) => !(h in ALLOWED))).toEqual([]);
  });

  it('the allow list holds no stale entries', () => {
    expect(Object.keys(ALLOWED).filter((k) => !hits.includes(k))).toEqual([]);
  });

  it('flags an email read with no tenant (self-test)', () => {
    const bad = "const r = await ddb.queryGSI(client, 'GSI1', GSIKeyBuilder.emailLookup(email), 'USER#', 'begins_with');";
    const good = "const r = await ddb.queryGSI(client, 'GSI1', GSIKeyBuilder.emailLookup(email), `TENANT#${tenantId}`, 'eq');";
    expect(untenantedReads('x.ts', bad)).toEqual(['x.ts | email lookup']);
    expect(untenantedReads('x.ts', good)).toEqual([]);
  });
});
