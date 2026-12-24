/**
 * #536 — every script here that writes refuses a tenant that is not a confirmed
 * dev tenant before its first write. This reads the scripts; nothing is run and
 * nothing is contacted.
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { PROBES } from './academics-core-smoke';

const read = (name: string) => readFileSync(join(__dirname, name), 'utf8');
const scripts = readdirSync(__dirname).filter((f) => /\.(ts|sh)$/.test(f) && !f.endsWith('.spec.ts')).sort();

const WRITE_SIGNS = [
  /['"`](post|put|patch|delete)['"`]/i,
  /\.(post|put|patch|delete)\s*(<[^>()]*>)?\(/,
  /\b(Put|Update|Delete|Create|BatchWrite|TransactWrite|Publish|Invoke)\w*Command\b/,
  /\bAdmin(Create|Set|Delete|Update|Add|Remove|Disable|Enable)\w*Command\b/,
  /\bcurl\b[^\n]*\s(-X\s*(POST|PUT|PATCH|DELETE)\b|-d\s|--data)/,
];
const writes = (source: string) => WRITE_SIGNS.some((sign) => sign.test(source));

/** Look like they write but need no guard. `holds` fails when the reason stops being true. */
const EXCEPTIONS: Record<string, { reason: string; holds: () => boolean }> = {
  'academics-core-smoke.ts': {
    reason: 'the read-only production gate; its one POST is a counter repair sent as a dry run',
    holds: () => PROBES.filter((p) => p.method !== 'GET').every((p) => p.path === '/academics/repairs/section-counters' && !('apply' in (p.body ?? {}))),
  },
  'apigw-catch-all-smoke.ts': {
    reason: 'sends GET and OPTIONS only; POST is a preflight header value',
    holds: () => !/call\(\s*['"](POST|PUT|PATCH|DELETE)/.test(read('apigw-catch-all-smoke.ts')),
  },
  'floci-us-microschool-seed.ts': {
    reason: 'refuses any address but the local emulator',
    holds: () => read('floci-us-microschool-seed.ts').includes('(localhost|127\\.0\\.0\\.1|floci)'),
  },
  'lambda-direct-invoke.ts': {
    reason: 'invokes the functions with GET events only',
    holds: () => readdirSync(join(__dirname, '../lambda-events')).filter((f) => f.endsWith('.json'))
      .every((f) => JSON.parse(readFileSync(join(__dirname, '../lambda-events', f), 'utf8')).httpMethod === 'GET'),
  },
};

/** Refuse by the same tenant rule without calling requireDevTenant: each names the call that does it. */
const OWN_CHECK: Record<string, string> = {
  'academics-wave1-behaviour.ts': 'await setup(', // lib/wave1-run.ts
  'academics-wave1-writes.ts': 'await setup(', // lib/wave1-run.ts
  'documents-live.ts': 'assertTestTenant(',
  'finance-term-rehearsal.ts': 'assertRehearsalTenant(',
  'persona-journeys.ts': 'assertTestTenant(',
  'post-deploy-batch3.ts': 'assertTestTenant(',
  'post-deploy-bus-hostel.ts': 'assertTestTenant(',
  'post-deploy-features.ts': 'assertTestTenant(',
  'post-deploy-roles.ts': 'assertTestTenant(',
  'scheduling-calendar-e2e.ts': 'assertTestTenant(',
};

const awaits = (node: ts.Node): boolean =>
  ts.isAwaitExpression(node) || (!ts.isFunctionLike(node) && !!ts.forEachChild(node, (child) => awaits(child) || undefined));

/** The bodies that run when the script starts: `main`/`run` when called at top level, or an async IIFE. */
function entryBodies(file: ts.SourceFile): ts.Block[] {
  const topLevel = file.statements.filter((s) => !ts.isFunctionDeclaration(s)).map((s) => s.getText(file)).join('\n');
  const bodies: ts.Block[] = [];
  const findIife = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isParenthesizedExpression(node.expression)) {
      const fn = node.expression.expression;
      if (ts.isArrowFunction(fn) && ts.isBlock(fn.body)) bodies.push(fn.body);
    }
    ts.forEachChild(node, findIife);
  };
  for (const s of file.statements) {
    if (ts.isFunctionDeclaration(s)) {
      const name = s.name?.text;
      if (s.body && (name === 'main' || name === 'run') && new RegExp(`\\b${name}\\(`).test(topLevel)) bodies.push(s.body);
    } else if (ts.isExpressionStatement(s)) {
      findIife(s);
    }
  }
  return bodies;
}

/** True when the first thing the entry awaits is the guard itself. */
function guardsFirst(source: string): boolean {
  const file = ts.createSourceFile('script.ts', source, ts.ScriptTarget.Latest, true);
  return entryBodies(file).some((body) => {
    const first = body.statements.find(awaits);
    return !!first && /^await requireDevTenant\(/.test(first.getText(file));
  });
}

describe('#536 — smoke scripts that write check the tenant first', () => {
  const needGuard = scripts.filter((f) => writes(read(f)) && !EXCEPTIONS[f] && !OWN_CHECK[f]);

  it.each(needGuard)('%s calls requireDevTenant before anything it awaits', (script) => {
    expect(guardsFirst(read(script))).toBe(true);
  });

  it.each(Object.entries(OWN_CHECK))('%s still makes its own check', (script, call) => {
    expect(read(script)).toContain(call);
    if (call === 'await setup(') expect(read('lib/wave1-run.ts')).toContain('assertTestTenant(');
  });

  it.each(Object.entries(EXCEPTIONS))('%s is still safe to except', (script, { holds }) => {
    expect(writes(read(script))).toBe(true);
    expect(holds()).toBe(true);
  });

  it('spots a write, and a guard that comes too late or not at all', () => {
    expect(writes("await api('post', '/x')")).toBe(true);
    expect(writes('await client.delete(`/x`)')).toBe(true);
    expect(writes("await api('get', '/x')")).toBe(false);
    expect(guardsFirst('async function main() { const a = 1; await requireDevTenant(u, t); await write(); } main();')).toBe(true);
    expect(guardsFirst('(async () => { await requireDevTenant(u, t); await write(); })();')).toBe(true);
    expect(guardsFirst('async function main() { await write(); await requireDevTenant(u, t); } main();')).toBe(false);
    expect(guardsFirst('async function main() { try { await write(); } finally {} await requireDevTenant(u, t); } main();')).toBe(false);
    expect(guardsFirst('async function main() { await write(); } main();')).toBe(false);
  });
});
