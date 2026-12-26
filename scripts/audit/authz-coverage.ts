#!/usr/bin/env ts-node
/**
 * authz-coverage.ts — Authorization coverage audit for EdForge controllers.
 *
 * Why this exists
 * ===============
 * The permission-matrix tests prove the decision engine is correct *where it is
 * applied*. They cannot tell you about an endpoint that forgot to apply it. For
 * a pilot greenlight the most dangerous gap is an endpoint that any
 * authenticated user (a Parent, a Student) can hit because it carries no
 * authorization. This script produces the honest map: every controller route,
 * its effective guards, and a classification — and fails CI if a new
 * un-reviewed unguarded route appears.
 *
 * Enforcement model (verified by inspection)
 * ==========================================
 * - AuthN: `@UseGuards(JwtAuthGuard)`, usually at the controller (class) level.
 * - AuthZ (resource): `@RequirePermission({resource, action})` read by
 *   `PermissionGuard`. CRITICAL: `PermissionGuard` is a NO-OP without the
 *   decorator (`if (!permission) return true`), so enforcement keys on the
 *   DECORATOR, not the guard.
 * - AuthZ (global role): `@RequireGlobalRole(...)` read by `GlobalRoleGuard`.
 * - Self-enforcing guards (no decorator needed): `IemisPermissionGuard`,
 *   `InternalApiKeyGuard`, `StaffWriteScopeGuard` (#2038), `StaffReadGuard` (denies portal accounts on staff
 *   HR reads).
 *
 * Classification
 * ==============
 * - `authz`       — has @RequirePermission / @RequireGlobalRole, or a
 *                   self-enforcing authz guard.
 * - `internal`    — InternalApiKeyGuard (service-to-service).
 * - `authn-only`  — authenticated (JwtAuthGuard) but NO authz enforcement.
 *                   Any logged-in user in the tenant can hit it. REVIEW.
 * - `public`      — no JwtAuthGuard at all. Unauthenticated. REVIEW.
 *
 * `authn-only` + `public` are REVIEW routes. The gate fails if any REVIEW route
 * is not in `scripts/audit/authz-allowlist.txt` (intentional, justified).
 *
 * Usage
 * =====
 *   npx ts-node scripts/audit/authz-coverage.ts            # gate (exit 1 on un-allowlisted REVIEW)
 *   npx ts-node scripts/audit/authz-coverage.ts --report <path>   # also write the markdown map
 *   npx ts-node scripts/audit/authz-coverage.ts --self-test       # parser unit checks
 */

import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVICE_DIRS = ['identity', 'academics', 'finance'].map((s) =>
  path.join(REPO_ROOT, 'server/application/microservices', s, 'src'),
);
const ALLOWLIST_PATH = path.join(__dirname, 'authz-allowlist.txt');
const FINANCE_MATRIX_PATH = path.join(__dirname, 'finance-access-matrix.txt');
const BASELINE_PATH = path.join(__dirname, 'authz-baseline.txt');

const HTTP_DECORATORS = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete', 'Options', 'Head', 'All']);
const AUTHN_GUARDS = new Set(['JwtAuthGuard']);
const SELF_ENFORCING_AUTHZ_GUARDS = new Set(['IemisPermissionGuard', 'InternalApiKeyGuard', 'StaffReadGuard', 'StaffWriteScopeGuard']);
const AUTHZ_DECORATORS = new Set(['RequirePermission', 'RequireGlobalRole', 'RequireIemisPermission']);

type Classification = 'authz' | 'internal' | 'authn-only' | 'public';

interface RouteCoverage {
  service: string;
  controller: string;
  method: string;
  routePath: string;
  guards: string[];
  authzDecorators: string[];
  /** The `@RequirePermission({ resource, action })` literal, when present. */
  permission?: { resource?: string; action?: string };
  classification: Classification;
  note?: string;
  /** The handler, or a same-class helper it calls, checks the caller owns the student (FIN-1.5 family tier). */
  ownership: boolean;
  key: string; // "METHOD /path"
}

/** Calls that decide family ownership in finance handlers. */
const OWNERSHIP_CALL = /\.\s*(enforceStudentOwnership|getLinkedStudentIds)\s*\(/;
const THIS_CALL = /\bthis\.([A-Za-z_$][\w$]*)\s*\(/g;

/** Does this method's body, or a same-class method it calls (transitively), make an ownership call? */
function enforcesOwnership(name: string, bodies: Map<string, string>, seen = new Set<string>()): boolean {
  if (seen.has(name)) return false;
  seen.add(name);
  const body = bodies.get(name);
  if (!body) return false;
  if (OWNERSHIP_CALL.test(body)) return true;
  for (const m of body.matchAll(THIS_CALL)) {
    if (bodies.has(m[1]) && enforcesOwnership(m[1], bodies, seen)) return true;
  }
  return false;
}

// ============================================================
// AST extraction
// ============================================================

function decoratorsOf(node: ts.Node): { name: string; args: ts.NodeArray<ts.Expression> | ts.Expression[] }[] {
  const decs = ts.canHaveDecorators(node) ? ts.getDecorators(node) : undefined;
  const out: { name: string; args: ts.Expression[] }[] = [];
  for (const d of decs ?? []) {
    const expr = d.expression;
    if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
      out.push({ name: expr.expression.text, args: Array.from(expr.arguments) });
    } else if (ts.isIdentifier(expr)) {
      out.push({ name: expr.text, args: [] });
    }
  }
  return out;
}

function stringArg(args: ts.Expression[]): string | undefined {
  const a = args[0];
  if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) return a.text;
  return undefined;
}

/** Guard names from a @UseGuards(...) decorator — bare `Guard` or `new Guard()`. */
function guardNames(args: ts.Expression[]): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (ts.isIdentifier(a)) out.push(a.text);
    else if (ts.isNewExpression(a) && ts.isIdentifier(a.expression)) out.push(a.expression.text);
  }
  return out;
}

/** `{ resource: 'billing', action: 'view', ... }` from a @RequirePermission(...) decorator. */
function permissionArg(args: ts.Expression[]): { resource?: string; action?: string } | undefined {
  const a = args[0];
  if (!a || !ts.isObjectLiteralExpression(a)) return undefined;
  const out: { resource?: string; action?: string } = {};
  for (const prop of a.properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
    const key = prop.name.text;
    if ((key === 'resource' || key === 'action') && ts.isStringLiteral(prop.initializer)) out[key] = prop.initializer.text;
  }
  return out;
}

function joinPath(prefix: string, sub: string): string {
  const parts = [prefix, sub].filter((p) => p && p.length > 0).join('/');
  let p = '/' + parts.replace(/\/+/g, '/').replace(/^\//, '');
  if (p.length > 1) p = p.replace(/\/$/, '');
  return p;
}

/**
 * Each authz decorator is only metadata: it is enforced by its own guard, and
 * no authz guard is registered globally (identity's only APP_GUARD is
 * SessionRevokedGuard). A decorator without its guard is NOT enforced — the
 * SEC-02 gap that let `POST /roles/backfill-from-staff` look authorized.
 */
const DECORATOR_GUARD: Record<string, string> = {
  RequirePermission: 'PermissionGuard',
  RequireGlobalRole: 'GlobalRoleGuard',
  RequireIemisPermission: 'IemisPermissionGuard',
};

function classify(guards: string[], authzDecorators: string[]): { classification: Classification; note?: string } {
  const hasAuthn = guards.some((g) => AUTHN_GUARDS.has(g));
  const hasSelfEnforcing = guards.some((g) => SELF_ENFORCING_AUTHZ_GUARDS.has(g));
  const enforcedDecorators = authzDecorators.filter((d) => guards.includes(DECORATOR_GUARD[d]));
  const unguardedDecorators = authzDecorators.filter((d) => !guards.includes(DECORATOR_GUARD[d]));
  const hasPermGuardNoDecorator =
    (guards.includes('PermissionGuard') || guards.includes('GlobalRoleGuard')) && authzDecorators.length === 0;

  if (guards.includes('InternalApiKeyGuard')) return { classification: 'internal' };
  if (enforcedDecorators.length > 0 || hasSelfEnforcing) return { classification: 'authz' };
  if (hasAuthn) {
    let note: string | undefined;
    if (unguardedDecorators.length > 0) {
      note = unguardedDecorators.map((d) => `@${d} without ${DECORATOR_GUARD[d]} (decorator alone is not enforced)`).join('; ');
    } else if (hasPermGuardNoDecorator) {
      note = 'authz guard present but NO @RequirePermission (no-op)';
    }
    return { classification: 'authn-only', note };
  }
  return { classification: 'public' };
}

/** Parse a single controller source into route coverage records. Pure — unit-testable. */
export function analyzeSource(source: string, service: string, controllerLabel: string): RouteCoverage[] {
  const sf = ts.createSourceFile(controllerLabel, source, ts.ScriptTarget.Latest, true);
  const routes: RouteCoverage[] = [];

  function visit(node: ts.Node) {
    if (ts.isClassDeclaration(node)) {
      const classDecs = decoratorsOf(node);
      const controllerDec = classDecs.find((d) => d.name === 'Controller');
      if (controllerDec) {
        const prefix = stringArg(controllerDec.args as ts.Expression[]) ?? '';
        const classGuards = classDecs
          .filter((d) => d.name === 'UseGuards')
          .flatMap((d) => guardNames(d.args as ts.Expression[]));
        const classAuthzDecorators = classDecs.filter((d) => AUTHZ_DECORATORS.has(d.name)).map((d) => d.name);
        const bodies = new Map<string, string>();
        for (const member of node.members) {
          if (ts.isMethodDeclaration(member) && member.body && ts.isIdentifier(member.name)) {
            bodies.set(member.name.text, member.body.getText(sf));
          }
        }

        // Routes declared on a base class are not read here, so such a controller fails until listed.
        if (node.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword)) {
          const name = node.name?.text ?? controllerLabel;
          routes.push({
            service,
            controller: controllerLabel,
            method: 'INHERITED',
            routePath: name,
            guards: classGuards,
            authzDecorators: [],
            classification: 'authn-only',
            note: 'controller extends a class; its inherited routes are not checked. Declare the routes on the controller',
            ownership: false,
            key: `INHERITED ${name}`,
          });
        }

        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member)) continue;
          const decs = decoratorsOf(member);
          const httpDec = decs.find((d) => HTTP_DECORATORS.has(d.name));
          if (!httpDec) continue;

          const sub = stringArg(httpDec.args as ts.Expression[]) ?? '';
          const methodGuards = decs.filter((d) => d.name === 'UseGuards').flatMap((d) => guardNames(d.args as ts.Expression[]));
          const methodAuthzDecorators = decs.filter((d) => AUTHZ_DECORATORS.has(d.name)).map((d) => d.name);
          const permissionDec =
            decs.find((d) => d.name === 'RequirePermission') ?? classDecs.find((d) => d.name === 'RequirePermission');
          const permission = permissionDec ? permissionArg(permissionDec.args as ts.Expression[]) : undefined;

          const guards = Array.from(new Set([...classGuards, ...methodGuards]));
          const authzDecorators = Array.from(new Set([...classAuthzDecorators, ...methodAuthzDecorators]));
          const httpMethod = httpDec.name.toUpperCase();
          const routePath = joinPath(prefix, sub);
          const { classification, note } = classify(guards, authzDecorators);

          routes.push({
            service,
            controller: controllerLabel,
            method: httpMethod,
            routePath,
            guards,
            authzDecorators,
            permission,
            classification,
            note,
            ownership: ts.isIdentifier(member.name) ? enforcesOwnership(member.name.text, bodies) : false,
            key: `${httpMethod} ${routePath}`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return routes;
}

// ============================================================
// File discovery
// ============================================================

/** Every source file: a `@Controller` class counts whatever its file is called. */
function findSourceFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', '__tests__'].includes(entry.name)) continue;
      out.push(...findSourceFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !/\.(spec|test|d)\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function analyzeAll(): RouteCoverage[] {
  const routes: RouteCoverage[] = [];
  for (const dir of SERVICE_DIRS) {
    const service = path.basename(path.dirname(dir));
    for (const file of findSourceFiles(dir)) {
      const source = fs.readFileSync(file, 'utf8');
      routes.push(...analyzeSource(source, service, path.basename(file)));
    }
  }
  return routes.sort((a, b) => a.key.localeCompare(b.key));
}

function readKeys(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.replace(/#.*$/, '').trim())
    .filter((l) => l.length > 0);
}

/**
 * The lists excuse a route by "METHOD /path", so a second handler on a listed
 * path would be excused with the first. Returns the keys that need splitting.
 */
export function sharedReviewKeys(routes: RouteCoverage[]): string[] {
  const count = new Map<string, number>();
  for (const r of routes) count.set(r.key, (count.get(r.key) ?? 0) + 1);
  const review = routes.filter((r) => r.classification === 'authn-only' || r.classification === 'public');
  return [...new Set(review.map((r) => r.key).filter((k) => count.get(k)! > 1))];
}

/** Union of intentional allowlist + the known-baseline (pending authz triage). */
function loadAllowlist(): Set<string> {
  return new Set([...readKeys(ALLOWLIST_PATH), ...readKeys(BASELINE_PATH)]);
}

/** Reproducibly (re)write authz-baseline.txt = all REVIEW keys minus the allowlist. */
function seedBaseline(routes: RouteCoverage[]): number {
  const allow = new Set(readKeys(ALLOWLIST_PATH));
  const keys = routes
    .filter((r) => r.classification === 'authn-only' || r.classification === 'public')
    .map((r) => r.key)
    .filter((k) => !allow.has(k))
    .sort();
  const header = [
    '# Authorization BASELINE — pre-existing authn-only routes pending authorization.',
    '# Reproducibly generated by: npx ts-node scripts/audit/authz-coverage.ts --seed-baseline',
    '# (= every authn-only/public route MINUS the intentional authz-allowlist.txt).',
    '#',
    '# These routes are authenticated (JwtAuthGuard) but carry NO guard-level',
    '# authorization. Recorded as the KNOWN baseline so the gate passes today and',
    '# fails on any NEW unguarded route. They are NOT approved — DRAIN this file as',
    '# endpoints gain guard-level authz. Priority + interpretation:',
    '# docs/alpha-launch/authz-coverage-findings.md',
    '',
  ];
  fs.writeFileSync(BASELINE_PATH, header.join('\n') + keys.join('\n') + '\n');
  console.log(`Wrote baseline (${keys.length} routes) → ${path.relative(REPO_ROOT, BASELINE_PATH)}`);
  return 0;
}


// ============================================================
// Finance access matrix (FIN-1.5)
// ============================================================

export type FinanceTier = 'staff' | 'family' | 'permission' | 'authn' | 'internal';
const FINANCE_TIERS = new Set<FinanceTier>(['staff', 'family', 'permission', 'authn', 'internal']);
/** Mirrors server/application/microservices/finance/src/common/auth/finance-access.ts. */
const FINANCE_STAFF_ROLES = ['Principal', 'VicePrincipal', 'Accountant'];
const FAMILY_ROLES = ['Parent', 'Student'];
export const MATRIX_ROLES = [
  'TenantAdmin', 'Principal', 'VicePrincipal', 'Accountant', 'Staff', 'Teacher', 'Counselor', 'Nurse', 'Parent', 'Student',
] as const;

/** `<tier> <METHOD> <path>` per line; `#` comments. */
export function parseFinanceMatrix(text: string): { entries: Map<string, FinanceTier>; problems: string[] } {
  const entries = new Map<string, FinanceTier>();
  const problems: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [tier, method, routePath, ...rest] = line.split(/\s+/);
    if (!FINANCE_TIERS.has(tier as FinanceTier) || !method || !routePath || rest.length > 0) {
      problems.push(`malformed matrix line: ${raw.trim()}`);
      continue;
    }
    const key = `${method} ${routePath}`;
    if (entries.has(key)) problems.push(`duplicate matrix entry: ${key}`);
    entries.set(key, tier as FinanceTier);
  }
  return { entries, problems };
}

/** Every finance route has exactly one entry, and the entry agrees with the route's guards. */
export function checkFinanceMatrix(routes: RouteCoverage[], entries: Map<string, FinanceTier>): string[] {
  const problems: string[] = [];
  const finance = routes.filter((r) => r.service === 'finance');
  const keys = new Set(finance.map((r) => r.key));
  for (const r of finance) {
    const tier = entries.get(r.key);
    const staffGuarded = r.guards.includes('FinanceStaffGuard');
    if (!tier) {
      problems.push(`no matrix entry: ${r.key} (${r.controller}) — add it to scripts/audit/finance-access-matrix.txt`);
      continue;
    }
    if (tier === 'staff' && !staffGuarded) problems.push(`${r.key}: tier staff but the route has no FinanceStaffGuard`);
    if (tier !== 'staff' && staffGuarded) problems.push(`${r.key}: runs FinanceStaffGuard but its tier is ${tier}`);
    if (tier === 'internal' && r.classification !== 'internal') problems.push(`${r.key}: tier internal but not InternalApiKeyGuard`);
    if (tier !== 'internal' && r.classification === 'internal') problems.push(`${r.key}: InternalApiKeyGuard but tier ${tier}`);
    if ((tier === 'staff' || tier === 'family' || tier === 'permission') && !r.permission?.action) {
      problems.push(`${r.key}: tier ${tier} but no @RequirePermission action`);
    }
    if (tier === 'family' && !r.ownership) {
      problems.push(`${r.key}: tier family but the handler never checks ownership (enforceStudentOwnership / getLinkedStudentIds)`);
    }
  }
  for (const key of entries.keys()) if (!keys.has(key)) problems.push(`stale matrix entry (no such route): ${key}`);
  return problems;
}

/** allow / own (own students only) / deny / — (not a user route), from identity's default role grants. */
export function financeRoleOutcome(
  tier: FinanceTier,
  permission: { resource?: string; action?: string } | undefined,
  role: (typeof MATRIX_ROLES)[number],
  grants: Record<string, string[]>,
  matches: (pattern: string, resource: string, action: string) => boolean,
): 'allow' | 'own' | 'deny' | '—' {
  if (tier === 'internal') return '—';
  if (tier === 'authn' || role === 'TenantAdmin') return 'allow';
  const permitted = (grants[role] ?? []).some((p) => matches(p, permission?.resource ?? '', permission?.action ?? ''));
  if (!permitted) return 'deny';
  if (tier === 'permission') return 'allow';
  if (FINANCE_STAFF_ROLES.includes(role)) return 'allow';
  return tier === 'family' && FAMILY_ROLES.includes(role) ? 'own' : 'deny';
}

function loadRoleGrants(): { grants: Record<string, string[]>; matches: (p: string, r: string, a: string) => boolean } {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const entity = require('../../server/application/microservices/identity/src/common/entities/role-assignment.entity');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const matcher = require('../../server/application/microservices/identity/src/common/utils/permission-matcher');
  return { grants: entity.DEFAULT_ROLE_PERMISSIONS, matches: matcher.matchesPermission };
}

function buildFinanceMatrixReport(routes: RouteCoverage[], entries: Map<string, FinanceTier>): string {
  const { grants, matches } = loadRoleGrants();
  const lines = [
    '## Finance access by role',
    '',
    '> Expected audience per route (`scripts/audit/finance-access-matrix.txt`) applied to identity\'s default',
    '> role grants. `own` = the caller\'s own students only. Per-assignment permission overrides are not shown.',
    '',
    `| Route | Tier | Permission | ${MATRIX_ROLES.join(' | ')} |`,
    `|---|---|---|${MATRIX_ROLES.map(() => '---').join('|')}|`,
  ];
  for (const r of routes.filter((x) => x.service === 'finance')) {
    const tier = entries.get(r.key);
    if (!tier) continue;
    const perm = r.permission?.action ? `${r.permission.resource}:${r.permission.action}` : '—';
    const cells = MATRIX_ROLES.map((role) => financeRoleOutcome(tier, r.permission, role, grants, matches));
    lines.push(`| \`${r.key}\` | ${tier} | ${perm} | ${cells.join(' | ')} |`);
  }
  lines.push('');
  return lines.join('\n');
}

// ============================================================
// Reporting
// ============================================================

function buildReport(routes: RouteCoverage[]): string {
  const counts = routes.reduce<Record<string, number>>((acc, r) => {
    acc[r.classification] = (acc[r.classification] ?? 0) + 1;
    return acc;
  }, {});
  const lines: string[] = [];
  lines.push('# Authorization Coverage — generated map');
  lines.push('');
  lines.push('> Generated by `scripts/audit/authz-coverage.ts`. Do not edit by hand.');
  lines.push('');
  lines.push(
    `**Totals:** ${routes.length} routes — ` +
      `authz ${counts.authz ?? 0}, internal ${counts.internal ?? 0}, ` +
      `**authn-only ${counts['authn-only'] ?? 0}**, **public ${counts.public ?? 0}**.`,
  );
  lines.push('');
  const review = routes.filter((r) => r.classification === 'authn-only' || r.classification === 'public');
  if (review.length) {
    lines.push('## REVIEW — routes without resource authorization');
    lines.push('');
    lines.push('| Class | Route | Guards | Note |');
    lines.push('|---|---|---|---|');
    for (const r of review) {
      lines.push(`| ${r.classification} | \`${r.key}\` | ${r.guards.join(', ') || '—'} | ${r.note ?? ''} |`);
    }
    lines.push('');
  }
  lines.push('## Full map');
  lines.push('');
  const services = Array.from(new Set(routes.map((r) => r.service))).sort();
  for (const service of services) {
    lines.push(`### ${service}`);
    lines.push('');
    lines.push('| Route | Class | Authz | Guards |');
    lines.push('|---|---|---|---|');
    for (const r of routes.filter((x) => x.service === service)) {
      lines.push(`| \`${r.key}\` | ${r.classification} | ${r.authzDecorators.join(', ') || '—'} | ${r.guards.join(', ') || '—'} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

// ============================================================
// Self-test
// ============================================================

function selfTest(): number {
  const fixture = `
    @Controller('demo')
    @UseGuards(JwtAuthGuard)
    export class DemoController {
      @Get(':id')
      @UseGuards(PermissionGuard)
      @RequirePermission({ resource: 'students', action: 'view' })
      getOne() {}

      @Get()
      listAll() {}                      // authn-only (no decorator)

      @Post()
      @UseGuards(PermissionGuard)
      createNoDecorator() {}            // authn-only — guard present, no decorator (no-op)

      @Delete(':id')
      @UseGuards(InternalApiKeyGuard)
      internalOnly() {}                 // internal

      @Patch('iemis')
      @UseGuards(new IemisPermissionGuard())
      iemisNewExpr() {}                 // authz — self-enforcing guard via new-expression

      @Get('staff')
      @UseGuards(StaffReadGuard)
      staffRead() {}                    // authz — self-enforcing staff-read guard

      @Post('backfill')
      @RequireGlobalRole('TenantAdmin')
      backfillNoGuard() {}              // authn-only — decorator without GlobalRoleGuard (SEC-02)

      @Put('perm-no-guard')
      @RequirePermission({ resource: 'students', action: 'edit' })
      permNoGuard() {}                  // authn-only — decorator without PermissionGuard

      @Post('admin')
      @UseGuards(GlobalRoleGuard)
      @RequireGlobalRole('TenantAdmin')
      adminGuarded() {}                 // authz — decorator with its guard
    }

    @Controller('public-thing')
    export class PublicController {
      @Get('health')
      health() {}                       // public (no JwtAuthGuard)
    }
  `;
  const routes = analyzeSource(fixture, 'identity', 'demo.controller.ts');
  const by = (k: string) => routes.find((r) => r.key === k);
  const checks: [string, boolean][] = [
    ['authz route', by('GET /demo/:id')?.classification === 'authz'],
    ['authn-only (no decorator at all)', by('GET /demo')?.classification === 'authn-only'],
    ['authn-only + no-op note', by('POST /demo')?.note?.includes('no-op') === true],
    ['internal', by('DELETE /demo/:id')?.classification === 'internal'],
    ['new-expression self-enforcing guard → authz', by('PATCH /demo/iemis')?.classification === 'authz'],
    ['StaffReadGuard self-enforcing → authz', by('GET /demo/staff')?.classification === 'authz'],
    ['public', by('GET /public-thing/health')?.classification === 'public'],
    ['decorator without its guard → authn-only (SEC-02)', by('POST /demo/backfill')?.classification === 'authn-only'],
    ['decorator-without-guard note names the missing guard', by('POST /demo/backfill')?.note?.includes('GlobalRoleGuard') === true],
    ['RequirePermission without PermissionGuard → authn-only', by('PUT /demo/perm-no-guard')?.classification === 'authn-only'],
    ['RequireGlobalRole with GlobalRoleGuard → authz', by('POST /demo/admin')?.classification === 'authz'],
    ['route count', routes.length === 10],
    ['permission literal parsed', by('GET /demo/:id')?.permission?.action === 'view'],
  ];

  // FIN-1.5 finance matrix: a new route without an entry, a tier the guards
  // contradict, and a stale entry all fail.
  const financeFixture = `
    @Controller('finance/schools/:schoolId/things')
    @UseGuards(JwtAuthGuard)
    export class ThingsController {
      @Get()
      @UseGuards(PermissionGuard, FinanceStaffGuard)
      @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
      list() {}

      @Post('scratch')
      @UseGuards(PermissionGuard)
      @RequirePermission({ resource: 'billing', action: 'create', schoolIdParam: 'schoolId' })
      scratch() {}
    }
  `;
  const financeRoutes = analyzeSource(financeFixture, 'finance', 'things.controller.ts');
  // #718: a family route must check ownership in its handler or a helper it calls.
  const familyFixture = `
    @Controller('finance/schools/:schoolId/owned')
    @UseGuards(JwtAuthGuard, PermissionGuard)
    export class OwnedController {
      @Get(':id')
      @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
      async direct() { await this.identityClient.enforceStudentOwnership(x.studentId, s, c); }

      @Get(':id/via-helper')
      @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
      async viaHelper() { return this.loadOwned(); }

      @Get(':id/scratch')
      @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
      async scratch() { return this.service.get(); }

      private async loadOwned() { await this.check(); }
      private async check() { await this.identityClient.getLinkedStudentIds(u, s, c); }
    }
  `;
  const familyRoutes = analyzeSource(familyFixture, 'finance', 'owned.controller.ts');
  const familyProblems = checkFinanceMatrix(
    familyRoutes,
    parseFinanceMatrix(
      'family GET /finance/schools/:schoolId/owned/:id\nfamily GET /finance/schools/:schoolId/owned/:id/via-helper\nfamily GET /finance/schools/:schoolId/owned/:id/scratch',
    ).entries,
  );
  const good = parseFinanceMatrix(
    'staff GET /finance/schools/:schoolId/things\npermission POST /finance/schools/:schoolId/things/scratch',
  );
  const missing = checkFinanceMatrix(financeRoutes, parseFinanceMatrix('staff GET /finance/schools/:schoolId/things').entries);
  const wrongTier = checkFinanceMatrix(
    financeRoutes,
    parseFinanceMatrix('permission GET /finance/schools/:schoolId/things\nstaff POST /finance/schools/:schoolId/things/scratch').entries,
  );
  const stale = checkFinanceMatrix(
    financeRoutes,
    new Map([...good.entries, ['GET /finance/gone', 'staff' as FinanceTier]]),
  );
  const grants = { Parent: ['billing:view', 'billing:create'], Accountant: ['billing:*'], Staff: ['billing:view'] };
  const match = (p: string, r: string, a: string) => p === `${r}:*` || p === `${r}:${a}`;
  const view = { resource: 'billing', action: 'view' };
  checks.push(
    ['finance matrix: consistent entries pass', good.problems.length === 0 && checkFinanceMatrix(financeRoutes, good.entries).length === 0],
    ['finance matrix: a scratch route with no entry fails', missing.some((m) => m.startsWith('no matrix entry: POST /finance/schools/:schoolId/things/scratch'))],
    ['finance matrix: staff guard vs tier mismatch fails both ways', wrongTier.length === 2],
    ['finance matrix: stale entry fails', stale.some((m) => m.startsWith('stale matrix entry'))],
    ['finance matrix: malformed line reported', parseFinanceMatrix('stafff GET /x').problems.length === 1],
    ['family tier: ownership in the handler or a helper passes; a scratch route without it fails',
      familyProblems.length === 1 && familyProblems[0].startsWith('GET /finance/schools/:schoolId/owned/:id/scratch: tier family but the handler never checks ownership')],
    ['role outcome: staff tier denies Parent, allows Accountant', financeRoleOutcome('staff', view, 'Parent', grants, match) === 'deny' && financeRoleOutcome('staff', view, 'Accountant', grants, match) === 'allow'],
    ['role outcome: family tier gives Parent own, Staff deny', financeRoleOutcome('family', view, 'Parent', grants, match) === 'own' && financeRoleOutcome('family', view, 'Staff', grants, match) === 'deny'],
    ['role outcome: permission tier follows the grant', financeRoleOutcome('permission', view, 'Staff', grants, match) === 'allow' && financeRoleOutcome('permission', view, 'Teacher', grants, match) === 'deny'],
  );
  const inherited = analyzeSource(
    `@Controller('demo') export class ChildController extends Base {}`, 'demo', 'child.ts');
  const twice = analyzeSource(
    `@Controller('demo') @UseGuards(JwtAuthGuard) export class TwiceController {
       @Get() open() {}
       @Get() @UseGuards(PermissionGuard) @RequirePermission({ resource: 'students', action: 'view' }) closed() {}
     }`, 'demo', 'twice.ts');
  checks.push(
    ['a controller that extends a class is flagged', inherited.some((r) => r.key === 'INHERITED ChildController')],
    ['a listed path with a second handler is flagged', sharedReviewKeys(twice).join() === 'GET /demo'],
  );
  let ok = true;
  for (const [name, pass] of checks) {
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`);
    if (!pass) ok = false;
  }
  return ok ? 0 : 1;
}

// ============================================================
// CLI
// ============================================================

function main(): number {
  const argv = process.argv.slice(2);
  if (argv.includes('--self-test')) return selfTest();

  const routes = analyzeAll();

  if (argv.includes('--list-review')) {
    for (const r of routes.filter((x) => x.classification === 'authn-only' || x.classification === 'public')) {
      console.log(r.key);
    }
    return 0;
  }

  if (argv.includes('--seed-baseline')) return seedBaseline(routes);

  const allowlist = loadAllowlist();
  const matrix = parseFinanceMatrix(fs.readFileSync(FINANCE_MATRIX_PATH, 'utf8'));
  const matrixProblems = [...matrix.problems, ...checkFinanceMatrix(routes, matrix.entries)];

  const reportIdx = argv.indexOf('--report');
  if (reportIdx !== -1 && argv[reportIdx + 1]) {
    const outPath = path.resolve(REPO_ROOT, argv[reportIdx + 1]);
    fs.writeFileSync(outPath, buildReport(routes) + '\n' + buildFinanceMatrixReport(routes, matrix.entries));
    console.log(`Wrote coverage map → ${path.relative(REPO_ROOT, outPath)}`);
  }

  if (matrixProblems.length > 0) {
    console.error(`\n✗ finance access matrix: ${matrixProblems.length} problem(s):\n`);
    for (const m of matrixProblems) console.error(`  ${m}`);
    console.error('');
  } else {
    console.log(`✓ Finance access matrix covers all ${matrix.entries.size} finance routes.`);
  }

  const review = routes.filter((r) => r.classification === 'authn-only' || r.classification === 'public');
  const unallowlisted = review.filter((r) => !allowlist.has(r.key));

  const counts = routes.reduce<Record<string, number>>((acc, r) => {
    acc[r.classification] = (acc[r.classification] ?? 0) + 1;
    return acc;
  }, {});
  console.log(
    `\nauthz-coverage: ${routes.length} routes — authz ${counts.authz ?? 0}, internal ${counts.internal ?? 0}, ` +
      `authn-only ${counts['authn-only'] ?? 0}, public ${counts.public ?? 0}`,
  );

  const shared = sharedReviewKeys(routes);
  for (const key of shared) console.error(`✗ two handlers share ${key}, so one list entry would excuse both`);

  if (unallowlisted.length === 0) {
    console.log(`✓ Every authn-only/public route is allowlisted (${allowlist.size} entries).`);
    return matrixProblems.length === 0 && shared.length === 0 ? 0 : 1;
  }

  console.error(`\n✗ ${unallowlisted.length} route(s) lack resource authorization and are NOT allowlisted:\n`);
  for (const r of unallowlisted) {
    console.error(`  [${r.classification}] ${r.key}   (${r.controller}; guards: ${r.guards.join(', ') || 'none'})${r.note ? ` — ${r.note}` : ''}`);
  }
  console.error(
    `\nResolve each: add resource authorization (@RequirePermission / @RequireGlobalRole), or — if intentionally\n` +
      `open — add the route key to scripts/audit/authz-allowlist.txt with a one-line justification.`,
  );
  return 1;
}

if (require.main === module) {
  process.exit(main());
}
