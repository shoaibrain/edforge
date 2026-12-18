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

function markedRoutes(): string[] {
  const out: string[] = [];
  for (const file of controllers(path.join(APP, 'microservices'))) {
    const src = fs.readFileSync(file, 'utf8');
    const prefix = /@Controller\(\s*'([^']*)'\s*\)/.exec(src)?.[1] ?? '';
    const re = /@PublicRoute\(\)\s*((?:@\w+\([^)]*\)\s*)*?)@(Get|Post|Put|Patch|Delete)\(\s*(?:'([^']*)')?\s*\)/g;
    for (let m = re.exec(src); m; m = re.exec(src)) {
      const route = ['', prefix, m[3] ?? ''].join('/').replace(/\/+/g, '/').replace(/\/$/, '').replace(/:(\w+)/g, '{$1}');
      out.push(`${m[2].toLowerCase()} ${route}`);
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
  const marked = markedRoutes();
  it('finds the marked routes', () => {
    expect(marked.length).toBeGreaterThanOrEqual(3);
  });
  it.each(marked)('%s has no security in tenant-api-prod.json', (route) => {
    expect(noSecurityOps().has(route)).toBe(true);
  });
});
