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
 * - IAM holds only identity's GSI3 to the tenant, so identity's GSI1 and GSI2
 *   reads name it as well.
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..', 'microservices');
const NO_TENANT_INDEXES = ['GSI8', 'GSI9', 'GSI10', 'GSI13'];
const IDENTITY_UNBOUND_INDEXES = ['GSI1', 'GSI2'];

/** `file | index` read without a tenant in the call, and why that is safe. */
export const ALLOWED: Record<string, string> = {
  'identity/src/schools/schools.service.ts | GSI8':
    'create-time check that an IEMIS school code is unused by any tenant; returns only whether a row exists and the caller is told nothing about the other tenant',
  'identity/src/calendar-blocks/calendar-block.service.ts | GSI9':
    'blockId comes from a block row already read with the caller tenant-scoped client, so the child dates are that tenant\'s',
  'academics/src/families/families.service.ts | GSI2 | studentId':
    'enforces one-family-per-student at link time; the studentId was read with the caller tenant-scoped client first and the result is only a membership check',
  'academics/src/students/admissions.service.ts | GSI2 | studentId':
    'the lookup only yields keys, and the follow-up getItem is keyed by the caller tenant, so another tenant\'s row is never returned',
  'identity/src/tenants/tenants.service.ts | GSI1':
    'finds which tenant owns a subdomain, before there is a caller tenant',
  'identity/src/leave/leave.service.ts | GSI1':
    'the rows are filtered by tenantId as they are read',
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

function splitArgs(call: string): string[] {
  const open = call.indexOf('(');
  const args: string[] = [];
  let depth = 0;
  let cur = '';
  let inTemplate = false;
  for (let i = open + 1; i < call.length - 1; i++) {
    const ch = call[i];
    if (ch === '`') inTemplate = !inTemplate;
    if (!inTemplate && '([{'.includes(ch)) depth++;
    if (!inTemplate && ')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0 && !inTemplate) {
      args.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  args.push(cur.trim());
  return args;
}

/** True when `name` is assigned, anywhere in the file, from an expression that names the tenant. */
function assignedFromTenant(text: string, name: string): boolean {
  return new RegExp(`(?:const|let)\\s+${name}\\b[^=]*=[^;]*(?:tenantId|TENANT#)`).test(text);
}

/** `queryGSI` on GSI2 or GSI3 keyed by a bare id (`studentId`, `exam#${id}`): the partition key has no tenant. */
function bareIdReads(file: string, text: string): string[] {
  const hits: string[] = [];
  if (file.endsWith('common/services/dynamodb-client.service.ts')) return hits;
  for (const call of queryCalls(text)) {
    const args = splitArgs(call.replace(/^queryGSI(\w*)\s*<[\s\S]*?>\s*\(/, 'queryGSI$1('));
    const wrapper = /^queryGSI([23])(?:Range)?\b/.exec(call);
    const generic = /^queryGSI\s*[<(]/.test(call);
    const index = wrapper ? `GSI${wrapper[1]}` : generic ? /^['"](GSI[23])['"]$/.exec(args[1] ?? '')?.[1] : undefined;
    if (!index) continue;
    const pk = (wrapper ? args[1] : args[2]) ?? '';
    if (/^[`'"]?(TOKEN|EMAIL)#/.test(pk) || /GSIKeyBuilder\.|KeyBuilder\./.test(pk)) continue;
    if (/^(gsi\dpk|gsi\d|pk|partition)$/.test(pk) && assignedFromTenant(text, pk)) continue;
    if (/tenantId/.test(call.replace(/^queryGSI\w*\s*<[\s\S]*?>/, ''))) continue;
    hits.push(`${file} | ${index} | ${pk.replace(/\s+/g, ' ')}`);
  }
  return hits;
}

/** Identity reads on an index IAM does not hold to the tenant. A `TOKEN#` key is the caller's own token. */
function identityReads(file: string, text: string): string[] {
  if (!file.startsWith('identity/') || file.endsWith('dynamodb-client.service.ts')) return [];
  const hits: string[] = [];
  for (const call of queryCalls(text)) {
    const args = splitArgs(call.replace(/^queryGSI\s*<[\s\S]*?>\s*\(/, 'queryGSI('));
    const index = /^['"](GSI\d+)['"]$/.exec(args[1] ?? '')?.[1];
    if (!index || !IDENTITY_UNBOUND_INDEXES.includes(index)) continue;
    const pk = args[2] ?? '';
    if (/tenantId|TENANT#/.test(call.replace(/^queryGSI\s*<[\s\S]*?>/, ''))) continue;
    if (/^`TOKEN#/.test(pk) || (/^\w+$/.test(pk) && assignedFromTenant(text, pk))) continue;
    hits.push(`${file} | ${index}`);
  }
  return hits;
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
  return [...new Set([...hits, ...identityReads(file, text), ...bareIdReads(file, text)])];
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

  it('flags an identity GSI1 read with no tenant (self-test)', () => {
    const bad = "const ayPk = `ACADYEAR#${id}`; await ddb.queryGSI<Row>(client, 'GSI1', ayPk);";
    const good = "await ddb.queryGSI<Row>(client, 'GSI1', pk, undefined, 'eq', 'tenantId = :t', { ':t': context.tenantId });";
    expect(untenantedReads('identity/src/x.ts', bad)).toEqual(['identity/src/x.ts | GSI1']);
    expect(untenantedReads('identity/src/x.ts', good)).toEqual([]);
  });

  it('flags an email read with no tenant (self-test)', () => {
    const bad = "const r = await ddb.queryGSI(client, 'GSI1', GSIKeyBuilder.emailLookup(email), 'USER#', 'begins_with');";
    const good = "const r = await ddb.queryGSI(client, 'GSI1', GSIKeyBuilder.emailLookup(email), `TENANT#${tenantId}`, 'eq');";
    expect(untenantedReads('x.ts', bad)).toEqual(['x.ts | email lookup']);
    expect(untenantedReads('x.ts', good)).toEqual([]);
  });
});
