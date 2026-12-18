import * as fs from 'fs';
import * as path from 'path';

// @PublicRoute switches off JWT validation and the token-derived global guards
// on a handler, so it may only sit where API Gateway has no authorizer.
const APP = path.join(__dirname, '..');
const SPEC = JSON.parse(fs.readFileSync(path.join(APP, '..', 'lib', 'tenant-api-prod.json'), 'utf8')) as {
  paths: Record<string, Record<string, { security?: unknown[] } | undefined>>;
};

function controllers(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : controllers(full);
    return e.name.endsWith('.controller.ts') ? [full] : [];
  });
}

interface Marked { routes: string[]; markers: number; classLevel: boolean }

// Reads each run of consecutive decorators, in either order, and pairs a
// @PublicRoute() with the HTTP method decorator in the same run.
function markedRoutes(): Marked {
  const out: Marked = { routes: [], markers: 0, classLevel: false };
  for (const file of controllers(path.join(APP, 'microservices'))) {
    const src = fs.readFileSync(file, 'utf8');
    out.markers += (src.match(/@PublicRoute\(/g) ?? []).length;
    const prefix = /@Controller\(\s*'([^']*)'\s*\)/.exec(src)?.[1] ?? '';
    const run = /(?:@\w+\((?:[^()]|\([^()]*\))*\)\s*)+/g;
    for (let r = run.exec(src); r; r = run.exec(src)) {
      if (!r[0].includes('@PublicRoute(')) continue;
      if (/^\s*(?:export\s+)?(?:abstract\s+)?class\b/.test(src.slice(r.index + r[0].length))) out.classLevel = true;
      const m = /@(Get|Post|Put|Patch|Delete)\(\s*(?:'([^']*)')?\s*\)/.exec(r[0]);
      if (!m) continue;
      const route = ['', prefix, m[2] ?? ''].join('/').replace(/\/+/g, '/').replace(/\/$/, '').replace(/:(\w+)/g, '{$1}');
      out.routes.push(`${m[1].toLowerCase()} ${route}`);
    }
  }
  return out;
}

function noSecurityOps(): Set<string> {
  const set = new Set<string>();
  for (const [p, ops] of Object.entries(SPEC.paths)) {
    for (const [method, op] of Object.entries(ops)) {
      if (method !== 'options' && op && (!op.security || op.security.length === 0)) set.add(`${method} ${p}`);
    }
  }
  return set;
}

describe('@PublicRoute only marks routes served without an authorizer', () => {
  const found = markedRoutes();
  it('finds the marked routes', () => {
    expect(found.routes.length).toBeGreaterThanOrEqual(3);
  });
  it('every marker is paired with a route method, and none is class-level', () => {
    expect(found.classLevel).toBe(false);
    expect(found.routes.length).toBe(found.markers);
  });
  it.each(found.routes)('%s has no security in tenant-api-prod.json', (route) => {
    expect(noSecurityOps().has(route)).toBe(true);
  });
});
