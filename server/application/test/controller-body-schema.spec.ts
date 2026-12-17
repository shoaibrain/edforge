/**
 * Every controller request body is validated by a schema.
 *
 * The global ZodValidationPipe only checks a body typed as a createZodDto
 * class. A body typed as an inline object, `any`, `unknown`, a Record or a
 * plain interface reaches the handler unchecked, so a missing field becomes a
 * 500 and an extra field can reach a write. This spec reads every non-test
 * `*.controller.ts` and finds each `@Body()` parameter. A body passes when its
 * type is a class declared with `extends createZodDto(...)`, or when it is
 * weakly typed and the handler parses it with a schema (`safeParse(`,
 * `.parse(`, a `parse...(` helper or `ZodValidationException`). Every other body
 * must be listed in BASELINE with the reason it is safe; the list may only
 * shrink.
 */
import * as fs from 'fs';
import * as path from 'path';

interface Exemption {
  file: string;
  type: string;
  reason: string;
}

const ROOT = path.resolve(__dirname, '../microservices');
const HANDLER_WINDOW_LINES = 60;

export const BASELINE: Exemption[] = [
  {
    file: 'finance/src/invoices/invoices.controller.ts',
    type: '{ overrideAgreement?: unknown; overrideReason?: unknown }',
    reason: 'optional body; the handler reads only `overrideAgreement === true` and a string `overrideReason` (cut to 500), nothing else',
  },
  {
    file: 'identity/src/academic-years/internal-academic-years.controller.ts',
    type: '{ schoolId?: string; closedAt?: string }',
    reason: 'internal route behind the internal API key; both fields are checked by hand (UUID and ISO date) before use',
  },
];

function controllerFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) controllerFiles(full, out);
    else if (/\.controller\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.ts$/.test(entry.name) && !/\.spec\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

export function zodClassNames(files: string[]): Set<string> {
  const names = new Set<string>();
  for (const file of files) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/class\s+(\w+)\s+extends\s+createZodDto\s*\(/g)) names.add(m[1]);
  }
  return names;
}

const WEAK_TYPE = /^(\{|any\b|unknown\b|Record<|object\b|Object\b)/;
const PARSE_CALL = String.raw`(?:\bsafeParse|(?<!Date)\.parse|\b(?:parse|validate)\w*(?:Body|With)(?:<[^>]*>)?)\s*\(`;

/** A parse call whose arguments mention the body parameter, so an unrelated parse cannot hide a gap. */
function parsesBody(window: string, name: string): boolean {
  return new RegExp(`${PARSE_CALL}[^;]*?\\b${name}\\b`).test(window);
}

/** The type text after `name:` up to the parameter's end, tracking brackets. */
function typeAt(text: string, start: number): string {
  let depth = 0;
  let i = start;
  for (; i < text.length; i++) {
    const c = text[i];
    if ('{(<['.includes(c)) depth++;
    else if ('})>]'.includes(c)) {
      if (depth === 0) break;
      depth--;
    } else if (c === ',' && depth === 0) break;
  }
  return text.slice(start, i).trim().replace(/\s+/g, ' ');
}

export function findUnvalidatedBodies(controllers: string[], zodClasses: Set<string>, root: string): Exemption[] {
  const found: Exemption[] = [];
  for (const file of controllers) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/@Body\([^)]*\)\s+(\w+)\??\s*:\s*/g)) {
      const start = (m.index ?? 0) + m[0].length;
      const type = typeAt(text, start);
      const bare = type.replace(/\s*\|\s*undefined$/, '');
      if (!WEAK_TYPE.test(bare) && zodClasses.has(bare)) continue;
      const rest = text.slice(start);
      const next = rest.indexOf('@Body(');
      const window = rest.slice(0, next === -1 ? rest.length : next).split('\n').slice(0, HANDLER_WINDOW_LINES).join('\n');
      if (parsesBody(window, m[1])) continue;
      found.push({ file: path.relative(root, file), type: bare, reason: '' });
    }
  }
  return found;
}

describe('controller request bodies are schema-validated', () => {
  const controllers = controllerFiles(ROOT);
  const classes = zodClassNames(sourceFiles(ROOT));
  const found = findUnvalidatedBodies(controllers, classes, ROOT);
  const keyOf = (e: { file: string; type: string }) => `${e.file} | ${e.type}`;

  it('scans the controllers (guards against an empty scan)', () => {
    expect(controllers.length).toBeGreaterThan(50);
    expect(classes.size).toBeGreaterThan(100);
  });

  it('every body is a zod class, parsed in the handler, or in the reviewed baseline', () => {
    const allowed = new Set(BASELINE.map(keyOf));
    expect(found.map(keyOf).filter((k) => !allowed.has(k))).toEqual([]);
  });

  it('the baseline holds no stale rows, so it can only shrink', () => {
    const present = new Set(found.map(keyOf));
    expect(BASELINE.map(keyOf).filter((k) => !present.has(k))).toEqual([]);
  });

  it('flags an inline, any, Record and interface-typed body, and a parse that is not on the body (self-test)', () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'body-gate-'));
    const file = path.join(dir, 'x.controller.ts');
    fs.writeFileSync(file, [
      'class A { post(@Body() a: { x: string }) { return a.x.toLowerCase(); } }',
      'class B { post(@Body() b: any) { return b; } }',
      'class C { post(@Body() c: Record<string, unknown>) { return c; } }',
      'class D { post(@Body() d: SomePlainInterface) { return d; } }',
      'class E { post(@Body() e: GoodDtoZ) { return e; } }',
      'class F { post(@Body() f: unknown) { return schema.safeParse(f); } }',
      'class G { post(@Body() g: unknown) { const q = other.safeParse(query); return g; } }',
    ].join('\n'));
    const result = findUnvalidatedBodies([file], new Set(['GoodDtoZ']), dir).map((e) => e.type);
    expect(result).toEqual(['{ x: string }', 'any', 'Record<string, unknown>', 'SomePlainInterface', 'unknown']);
  });
});
