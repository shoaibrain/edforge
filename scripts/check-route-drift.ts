/**
 * Route-drift linter — the routing contract between NestJS controllers, the
 * API Gateway specs and (cost-redesign C2.3) the Lambda functions.
 *
 * Four checks, every one of which used to be a 403/404 discovered after a
 * deploy:
 *
 *   1. Nest → spec: every controller route (identity, academics, finance) has
 *      a path in the spec surface — `tenant-api-prod.json` (API-A) plus
 *      `tenant-api-additions.json` (API-B only). A route missing here is a
 *      403 from API Gateway in prod.
 *   2. Spec → function: in the generated `tenant-api-lambda.json` every
 *      non-OPTIONS operation targets the function of the service whose
 *      controller declares the path (`microservices/identity/**` →
 *      identityFn, …, the analytics router → analyticsFn). Operations still
 *      on the VPC link must belong to the service the link serves (finance,
 *      until Sprint 5). This is the check nginx's prefix table used to embody.
 *   3. No residue: no Lambda-targeted operation carries `VPC_LINK`,
 *      `connectionId`, `requestParameters` or a `tenantPath` parameter, and
 *      every VPC-link-prefix operation is still `http_proxy`.
 *   4. Spec → Nest: every spec-surface path with a non-OPTIONS operation has
 *      a controller (or analytics router) route — the inverse of (1).
 *
 * Plus the API Gateway resource-node quota gate (2026-07-06 incident).
 *
 * Runs in CI via .github/workflows/lint-routes.yml together with
 * `npm run openapi:check` (the committed API-B spec must be current).
 * Path comparison is by SHAPE (`{param}` labels are metadata, API Gateway
 * matches on structure): a controller `:id` matches a spec `{invoiceId}`.
 *
 *   npm run lint:routes
 */
import * as fs from 'fs';
import * as path from 'path';

// ============================================
// Config
// ============================================

const REPO_ROOT = path.resolve(__dirname, '..');
const CONTROLLER_DIRS = [
  path.join(REPO_ROOT, 'server/application/microservices/identity/src'),
  path.join(REPO_ROOT, 'server/application/microservices/academics/src'),
  path.join(REPO_ROOT, 'server/application/microservices/finance/src'),
];
const OPENAPI_PATH = path.join(REPO_ROOT, 'server/lib/tenant-api-prod.json');
const LAMBDA_SPEC_PATH = path.join(REPO_ROOT, 'server/lib/tenant-api-lambda.json');
const ADDITIONS_PATH = path.join(REPO_ROOT, 'server/lib/tenant-api-additions.json');
const ROUTE_MAP_PATH = path.join(REPO_ROOT, 'server/lib/route-map.json');
const ANALYTICS_ROUTER_PATH = path.join(REPO_ROOT, 'server/lib/analytics/lambda/api/router.ts');

/** Stage variable that resolves each service's function (TARGET §2.2). */
export const SERVICE_FUNCTION: Record<string, string> = {
  identity: 'identityFn',
  academics: 'academicsFn',
  finance: 'financeFn',
  analytics: 'analyticsFn',
};
/** The service the VPC link still serves (finance until Sprint 5). */
export const VPCLINK_OWNER = 'financeFn';
const RESIDUE = ['VPC_LINK', 'connectionId', 'requestParameters', 'tenantPath', 'integration_uri'];

// Exempt routes — controller routes deliberately NOT in the OpenAPI document.
// The gateway list must not be the only thing hiding a route: once API
// Gateway forwards a whole prefix, any controller route under it is
// reachable by a signed-in caller. So each entry names its app-level gate:
// a guard class that must appear in an @UseGuards(...) of the controller
// file that declares the route, or `accepted: <reason>` when reaching it is
// harmless. Check (5) enforces this.
export const EXEMPT_PATH_GATES: Record<string, string> = {
  // Container-liveness probe (AuthController @Get('health')); no client calls
  // it and it returns no tenant data.
  '/auth/health': 'accepted: liveness probe, returns no data',

  // #1628 out-of-V1: texting guardians of absent students stays unshown. The
  // guard 404s every route on the controller unless acadAbsenceTexts is on.
  '/messages/guardians/absence': 'AbsenceTextsFlagGuard',
  '/messages/guardians/absence/template': 'AbsenceTextsFlagGuard',
  '/messages/guardians/absence/{sendId}': 'AbsenceTextsFlagGuard',
  '/messages/consents': 'AbsenceTextsFlagGuard',
};
const EXEMPT_PATHS = new Set<string>(Object.keys(EXEMPT_PATH_GATES));

// Known drift — routes missing from the OpenAPI doc, tolerated so the
// linter doesn't fail on every CI run and obscure NEW drift.
//
// **DRAINED to empty in Slice 2 (BH-2.1), 2026-07.** The prior 12 entries
// resolved as: 10 real operator-facing routes SPEC-ADDED to
// tenant-api-prod.json (admin/cleanup-expired-roles, users/{id}/roles/
// {schoolId}/change, users/{id}/roles/permissions/catalog,
// roles/backfill-from-staff [+new ^/roles nginx block], users/me/
// permissions, staff/by-email, sessions/user/{userId}[/revoke-all],
// school-years/current-all, schools/{schoolId}/users); /auth/health moved
// to EXEMPT_PATHS; and TWO entries were false labels produced by this
// script's former first-@Controller-only parsing of files with multiple
// controllers — now fixed (see parseController): /users/{id}/roles/
// backfill-from-staff was really /roles/backfill-from-staff, and
// /staff/{staffId}/credentials/expiring was really /credentials/expiring
// (already in-spec). Keep this set EMPTY: any new drift must be fixed
// (spec-add) or exempted, never parked here.
const KNOWN_DRIFT = new Set<string>([]);

// Pre-existing OpenAPI operations in tenant-api-prod.json that have no matching
// NestJS @Method handler (found when #1558 upgraded checks 1 & 4 from path-only
// to METHOD + path). Removing them from tenant-api-prod.json requires a
// shared-infra-stack deploy, so they are grandfathered here while ANY NEW
// unbacked spec method or missing controller method fails CI immediately.
export const KNOWN_SPEC_ONLY_METHODS = new Set<string>([
  'GET /academics/enrollments',
  'GET /schools/{}/academic-years/{}/grading-periods/{}',
  'GET /schools/{}/academic-years/{}/holidays/{}',
  'POST /schools/{}/configuration',
  'PUT /academics/students/{}',
  'PUT /schools/{}',
  'PUT /schools/{}/configuration',
  'PUT /users/{}',
  'PUT /users/{}/preferences',
]);

// ============================================
// Types
// ============================================

export interface ControllerRoute {
  /** Source file path relative to repo root, for error reporting. */
  sourceFile: string;
  /** Owning service (identity | academics | finance | analytics). */
  service: string;
  /** HTTP method (uppercased). */
  method: string;
  /** Full OpenAPI-shaped path, e.g. `/schools/{schoolId}/configuration`. */
  path: string;
}

// ============================================
// Controller parsing
// ============================================

// Global so a file with MORE THAN ONE @Controller (e.g. a param-scoped
// controller + an admin controller in the same .ts) is fully enumerated;
// each @Method binds to its nearest preceding @Controller, not the first
// one in the file. (Pre-fix, first-@Controller-only mis-attributed the
// second controller's routes — the source of two false KNOWN_DRIFT
// entries: /roles/backfill-from-staff and /credentials/expiring.)
const CONTROLLER_DECORATOR_RE = /@Controller\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/g;
const METHOD_DECORATOR_RE =
  /@(Get|Post|Put|Patch|Delete)\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/g;

/** Find every *.controller.ts under the given directory, recursively. */
function findControllerFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Skip node_modules + dist + tests
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '__tests__') continue;
      out.push(...findControllerFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.controller.ts') && !entry.name.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** Normalize NestJS path syntax to OpenAPI path syntax. */
function normalizePath(raw: string): string {
  // Strip leading + trailing slashes, then re-add a single leading slash.
  const stripped = raw.replace(/^\/+|\/+$/g, '');
  // NestJS `:param` → OpenAPI `{param}`.
  const openapied = stripped.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
  return openapied === '' ? '/' : '/' + openapied;
}

/** Join a controller prefix and a method subpath, OpenAPI-normalized. */
function joinPaths(prefix: string, subpath: string): string {
  const a = prefix.replace(/^\/+|\/+$/g, '');
  const b = subpath.replace(/^\/+|\/+$/g, '');
  if (!a && !b) return '/';
  if (!a) return normalizePath('/' + b);
  if (!b) return normalizePath('/' + a);
  return normalizePath('/' + a + '/' + b);
}

/** Parse one controller file and return every route it exposes. */
export function parseController(filePath: string, service = serviceOf(filePath)): ControllerRoute[] {
  return parseControllerSource(fs.readFileSync(filePath, 'utf8'), path.relative(REPO_ROOT, filePath), service);
}

/** identity | academics | finance from a microservices/<svc>/ path. */
export function serviceOf(filePath: string): string {
  const m = filePath.replace(/\\/g, '/').match(/microservices\/([a-z]+)\//);
  return m ? m[1] : 'unknown';
}

export function parseControllerSource(src: string, sourceFile: string, service: string): ControllerRoute[] {
  // Collect every @Controller with its source offset (a file may declare
  // several). Order of matchAll is source order.
  const controllers: Array<{ index: number; prefix: string }> = [];
  CONTROLLER_DECORATOR_RE.lastIndex = 0;
  let cm: RegExpExecArray | null;
  while ((cm = CONTROLLER_DECORATOR_RE.exec(src)) !== null) {
    controllers.push({ index: cm.index, prefix: cm[1] ?? '' });
  }
  if (controllers.length === 0) return []; // no @Controller — not a controller

  const routes: ControllerRoute[] = [];
  METHOD_DECORATOR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = METHOD_DECORATOR_RE.exec(src)) !== null) {
    // A routed @Method must live inside a @Controller class, i.e. after the
    // first @Controller. If one somehow appears before it, we can't know
    // its prefix — skip rather than mis-attribute it to controllers[0].
    if (match.index < controllers[0].index) continue;
    // Bind this @Method to the nearest @Controller declared BEFORE it.
    let prefix = controllers[0].prefix;
    for (const c of controllers) {
      if (c.index < match.index) prefix = c.prefix;
      else break;
    }
    const method = match[1].toUpperCase();
    const subpath = match[2] ?? '';
    const fullPath = joinPaths(prefix, subpath);
    routes.push({ sourceFile, service, method, path: fullPath });
  }
  return routes;
}

/**
 * The analytics API Lambda's router (`ROUTES` in router.ts) is the fourth
 * route source: `{ method: 'GET', pattern: /^\/analytics\/tenants\/([^/]+)$/ }`
 * → GET /analytics/tenants/{param}.
 */
export function parseAnalyticsRouterSource(src: string, sourceFile = 'server/lib/analytics/lambda/api/router.ts'): ControllerRoute[] {
  const routes: ControllerRoute[] = [];
  const re = /method:\s*'([A-Z]+)',\s*pattern:\s*\/\^((?:\\\/[^$]*?))\$\//g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const p = m[2].replace(/\\\//g, '/').replace(/\(\[\^\/\]\+\)/g, '{param}');
    routes.push({ sourceFile, service: 'analytics', method: m[1], path: p });
  }
  return routes;
}

// ============================================
// OpenAPI parsing
// ============================================

function readOpenApiPaths(): Set<string> {
  const raw = fs.readFileSync(OPENAPI_PATH, 'utf8');
  const doc = JSON.parse(raw);
  const paths = doc.paths ?? {};
  return new Set(Object.keys(paths));
}

// API Gateway matches on path STRUCTURE; `{param}` labels are metadata
// (the S1.3 periodId/termId incident documented in KNOWN_DRIFT above was
// this exact false-positive class). Compare shapes, not labels: a
// controller `:id` matches a spec `{invoiceId}` at the same position.
function shapeKey(p: string): string {
  return p.replace(/\{[^}]+\}/g, '{}');
}

// ============================================
// Spec helpers
// ============================================

type Operation = Record<string, unknown>;
type SpecDoc = { paths: Record<string, Record<string, Operation>> };
type RouteMap = { prefixes: Record<string, { target: 'lambda'; fn: string } | { target: 'vpclink' }> };

const prefixOf = (p: string) => p.split('/')[1] ?? '';
const ANY_METHOD = 'x-amazon-apigateway-any-method';
const GREEDY_SEGMENT = /^\{[^}]+\+\}$/;
const isOp = (method: string) => method === ANY_METHOD || (method !== 'options' && !method.startsWith('x-'));
const hasAuthorizer = (op: Operation) =>
  Array.isArray(op.security) && (op.security as Array<Record<string, unknown>>).some((x) => 'sharedApigatewayTenantApiAuthorizer' in x);
const methodLabel = (method: string) => (method === ANY_METHOD ? 'ANY' : method.toUpperCase());
const integrationOf = (op: Operation) => (op['x-amazon-apigateway-integration'] ?? {}) as { type?: string; uri?: string };
const fnOf = (op: Operation) => integrationOf(op).uri?.match(/\$\{stageVariables\.([A-Za-z]+)\}/)?.[1];

/** Path shape → the functions whose controllers declare it. */
export function ownershipIndex(routes: ControllerRoute[]): Map<string, Set<string>> {
  const idx = new Map<string, Set<string>>();
  for (const r of routes) {
    const fn = SERVICE_FUNCTION[r.service];
    if (!fn) continue;
    const key = shapeKey(r.path);
    if (!idx.has(key)) idx.set(key, new Set());
    idx.get(key)!.add(fn);
  }
  return idx;
}

/** `METHOD pathShape` → the functions whose controllers declare that HTTP method (#1558). */
export function methodOwnershipIndex(routes: ControllerRoute[]): Map<string, Set<string>> {
  const idx = new Map<string, Set<string>>();
  for (const r of routes) {
    const fn = SERVICE_FUNCTION[r.service];
    if (!fn) continue;
    const key = `${r.method.toUpperCase()} ${shapeKey(r.path)}`;
    if (!idx.has(key)) idx.set(key, new Set());
    idx.get(key)!.add(fn);
  }
  return idx;
}

// ============================================
// Checks (pure; main() wires the files)
// ============================================

/**
 * (5) Every exempt route has an app-level gate: its controller file applies
 * the named guard in an @UseGuards(...), or the entry is `accepted: <reason>`.
 */
export function checkExemptGates(
  routes: ControllerRoute[],
  gates: Record<string, string> = EXEMPT_PATH_GATES,
  readSource: (file: string) => string = (file) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'),
): string[] {
  const problems: string[] = [];
  for (const [exemptPath, gate] of Object.entries(gates)) {
    if (/^accepted: \S/.test(gate)) continue;
    const owners = routes.filter((r) => r.path === exemptPath);
    if (owners.length === 0) {
      problems.push(`${exemptPath}: exempt but no controller declares it; remove the entry`);
      continue;
    }
    const applied = new RegExp(`@UseGuards\\([^)]*\\b${gate}\\b`);
    for (const r of owners) {
      if (!applied.test(readSource(r.sourceFile))) {
        problems.push(`${r.method} ${exemptPath}: ${r.sourceFile} does not apply ${gate} in an @UseGuards(...)`);
      }
    }
  }
  return problems;
}

/** (1) Nest → spec surface. Returns missing `METHOD path` (or missing paths when given a path Set). */
export function checkNestToSpec(
  routes: ControllerRoute[],
  surfaceOrPaths: SpecDoc | Set<string>,
  exempt: Set<string> = EXEMPT_PATHS,
): Array<{ path: string; routes: ControllerRoute[] }> {
  const isSpecDoc = !(surfaceOrPaths instanceof Set);
  const pathShapes = new Set(
    (isSpecDoc ? Object.keys(surfaceOrPaths.paths) : [...surfaceOrPaths]).map(shapeKey),
  );
  const opKeys = new Set<string>();
  if (isSpecDoc) {
    for (const [p, item] of Object.entries(surfaceOrPaths.paths)) {
      const sk = shapeKey(p);
      for (const method of Object.keys(item)) {
        if (isOp(method)) opKeys.add(`${method.toUpperCase()} ${sk}`);
      }
    }
  }

  const missingByPath = new Map<string, ControllerRoute[]>();
  for (const r of routes) {
    if (exempt.has(r.path) || KNOWN_DRIFT.has(r.path)) continue;
    const sk = shapeKey(r.path);
    const present = isSpecDoc ? opKeys.has(`${r.method.toUpperCase()} ${sk}`) : pathShapes.has(sk);
    if (!present) {
      if (!missingByPath.has(r.path)) missingByPath.set(r.path, []);
      missingByPath.get(r.path)!.push(r);
    }
  }
  return [...missingByPath.entries()].map(([p, rs]) => ({ path: p, routes: rs }));
}

/** (2) Spec → function: each operation targets its owner. */
export function checkSpecToFunction(lambdaSpec: SpecDoc, ownership: Map<string, Set<string>>): string[] {
  const problems: string[] = [];
  // A catch-all prefix holds only `/{prefix}` and `/{prefix}/{proxy+}`: an
  // explicit sibling would take precedence and could drop the authorizer.
  const collapsed = Object.keys(lambdaSpec.paths).filter((p) => p.split('/').length === 3 && GREEDY_SEGMENT.test(p.split('/')[2])).map(prefixOf);
  for (const p of Object.keys(lambdaSpec.paths)) {
    const prefix = prefixOf(p);
    const segs = p.split('/');
    if (collapsed.includes(prefix) && segs.length > 2 && !(segs.length === 3 && GREEDY_SEGMENT.test(segs[2]))) {
      problems.push(`${p}: explicit path under the catch-all prefix /${prefix}`);
    }
  }
  for (const [p, item] of Object.entries(lambdaSpec.paths)) {
    const owners = ownership.get(shapeKey(p));
    for (const [method, op] of Object.entries(item)) {
      if (!isOp(method)) continue;
      const integ = integrationOf(op);
      if (method === ANY_METHOD) {
        const fn = fnOf(op);
        const prefix = prefixOf(p);
        const under = [...ownership.entries()].filter(([k]) => k === `/${prefix}` || k.startsWith(`/${prefix}/`));
        const fns = new Set(under.flatMap(([, v]) => [...v]));
        if (integ.type !== 'aws_proxy' || !fn) problems.push(`ANY ${p}: catch-all without an aws_proxy \${stageVariables.<fn>} integration`);
        else if (!hasAuthorizer(op)) problems.push(`ANY ${p}: catch-all without the authorizer`);
        else if (under.length === 0) problems.push(`ANY ${p}: catch-all but no controller declares a path under /${prefix}`);
        else if (fns.size !== 1 || !fns.has(fn)) problems.push(`ANY ${p}: targets ${fn} but /${prefix} routes live in ${[...fns].join(', ')}`);
        continue;
      }
      if (integ.type === 'aws_proxy') {
        const fn = fnOf(op);
        if (!fn) { problems.push(`${method.toUpperCase()} ${p}: aws_proxy integration without a \${stageVariables.<fn>} slot`); continue; }
        if (!owners) { problems.push(`${method.toUpperCase()} ${p}: targets ${fn} but no controller declares this path`); continue; }
        if (owners.size > 1) { problems.push(`${method.toUpperCase()} ${p}: declared by several services (${[...owners].join(', ')})`); continue; }
        if (!owners.has(fn)) problems.push(`${method.toUpperCase()} ${p}: targets ${fn} but the controller lives in the ${[...owners][0]} service`);
      } else if (integ.type === 'http_proxy') {
        if (!owners) { problems.push(`${method.toUpperCase()} ${p}: on the VPC link but no controller declares this path`); continue; }
        if (!owners.has(VPCLINK_OWNER)) problems.push(`${method.toUpperCase()} ${p}: on the VPC link (serves ${VPCLINK_OWNER}) but owned by ${[...owners].join(', ')}`);
      } else {
        problems.push(`${method.toUpperCase()} ${p}: unexpected integration type ${integ.type ?? 'none'}`);
      }
    }
  }
  return problems;
}

/** (3) No residue on Lambda-targeted operations; VPC-link prefixes untouched. */
export function checkNoResidue(lambdaSpec: SpecDoc, routeMap: RouteMap): string[] {
  const problems: string[] = [];
  for (const [p, item] of Object.entries(lambdaSpec.paths)) {
    const entry = routeMap.prefixes[prefixOf(p)];
    const vpc = entry?.target === 'vpclink';
    for (const [method, op] of Object.entries(item)) {
      if (!isOp(method)) continue;
      const text = JSON.stringify(op);
      if (vpc) {
        if (integrationOf(op).type !== 'http_proxy') problems.push(`${method.toUpperCase()} ${p}: VPC-link prefix but integration is ${integrationOf(op).type}`);
        continue;
      }
      for (const token of RESIDUE) if (text.includes(token)) problems.push(`${method.toUpperCase()} ${p}: residue "${token}" on a Lambda-targeted operation`);
    }
  }
  return problems;
}

/**
 * (4) Spec → Nest: every surface operation (`METHOD path`) has a matching
 * controller or analytics route (#1558). Falls back to path-only matching if
 * callers pass a path-keyed `ownershipIndex` map instead of `methodOwnershipIndex`.
 */
export function checkSpecToNest(
  surface: SpecDoc,
  ownership: Map<string, Set<string>>,
  knownSpecOnly: Set<string> = KNOWN_SPEC_ONLY_METHODS,
): string[] {
  const methodKeyed = [...ownership.keys()].some((k) => /^[A-Z]+ /.test(k));
  const problems: string[] = [];
  for (const [p, item] of Object.entries(surface.paths)) {
    const ops = Object.keys(item).filter(isOp);
    if (ops.length === 0) continue;
    const sk = shapeKey(p);
    if (!methodKeyed) {
      if (!ownership.has(sk)) problems.push(`${p}: in the spec but no controller or analytics route declares it`);
      continue;
    }
    for (const method of ops) {
      const m = method.toUpperCase();
      const mk = `${m} ${sk}`;
      if (knownSpecOnly.has(mk)) continue;
      if (!ownership.has(mk)) problems.push(`${m} ${p}: in the spec but no controller or analytics route declares it`);
    }
  }
  return problems;
}

/** API Gateway resource nodes for a set of paths (one node per unique segment prefix). */
/**
 * Resolve a templated path (`/schools/{schoolId}/x`) and method on a deployed
 * spec the way a REST API does: per segment a static child wins, then a path
 * variable, then a greedy `{x+}` that takes the rest. ANY answers every method
 * but OPTIONS when the method itself is absent. Path parameters are replaced
 * by a value no static segment uses.
 */
export function resolveRoute(spec: SpecDoc, method: string, templatedPath: string): { path: string; method: string; op: Operation } | undefined {
  const tree = new Map<string, string[]>();
  for (const p of Object.keys(spec.paths)) {
    const segs = p.split('/').filter(Boolean);
    for (let i = 0; i < segs.length; i++) {
      const parent = '/' + segs.slice(0, i).join('/');
      if (!tree.has(parent)) tree.set(parent, []);
      if (!tree.get(parent)!.includes(segs[i])) tree.get(parent)!.push(segs[i]);
    }
  }
  const want = templatedPath.split('/').filter(Boolean).map((x) => (/^\{[^}]+\}$/.test(x) ? '\u0000param' : x));
  let at = '/';
  for (let i = 0; i < want.length; i++) {
    const children = tree.get(at) ?? [];
    const next = children.find((c) => c === want[i])
      ?? children.find((c) => /^\{[^}]+\}$/.test(c) && !GREEDY_SEGMENT.test(c))
      ?? children.find((c) => GREEDY_SEGMENT.test(c));
    if (!next) return undefined;
    at = at === '/' ? `/${next}` : `${at}/${next}`;
    if (GREEDY_SEGMENT.test(next)) break;
  }
  const item = spec.paths[at];
  if (!item) return undefined;
  const m = method.toLowerCase();
  if (item[m]) return { path: at, method: m, op: item[m] };
  if (m !== 'options' && item[ANY_METHOD]) return { path: at, method: ANY_METHOD, op: item[ANY_METHOD] };
  return undefined;
}

const allowHeadersOf = (op: Operation | undefined): string[] =>
  ((((op?.['x-amazon-apigateway-integration'] as Record<string, unknown> | undefined)?.responses as Record<string, Record<string, Record<string, string>>> | undefined)
    ?.default?.responseParameters?.['method.response.header.Access-Control-Allow-Headers']) ?? '')
    .replace(/'/g, '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

/**
 * (6) Replay: every operation API Gateway served before the catch-all layout,
 * and every controller route, still resolves on the deployed spec to the same
 * function with the same authorizer requirement, and every preflight still
 * allows the headers it allowed. `source` is tenant-api-prod.json (the
 * contract); additions always sit behind the authorizer.
 */
export function checkReplay(
  lambdaSpec: SpecDoc,
  source: SpecDoc,
  additions: { paths: Record<string, { fn: string; methods: string[] }> },
  routeMap: RouteMap,
  routes: ControllerRoute[],
  exempt: Set<string> = EXEMPT_PATHS,
): string[] {
  const problems: string[] = [];
  const expectOp = (label: string, method: string, p: string, fn: string, authorized: boolean) => {
    const hit = resolveRoute(lambdaSpec, method, p);
    if (!hit) { problems.push(`${label} ${method.toUpperCase()} ${p}: no longer reachable`); return; }
    const where = `${methodLabel(hit.method)} ${hit.path}`;
    if (integrationOf(hit.op).type !== 'aws_proxy' || fnOf(hit.op) !== fn) problems.push(`${label} ${method.toUpperCase()} ${p}: lands on ${where} (${fnOf(hit.op) ?? integrationOf(hit.op).type}), expected ${fn}`);
    if (hasAuthorizer(hit.op) !== authorized) problems.push(`${label} ${method.toUpperCase()} ${p}: lands on ${where} ${hasAuthorizer(hit.op) ? 'with' : 'without'} the authorizer, expected ${authorized ? 'with' : 'without'}`);
  };
  for (const [p, item] of Object.entries(source.paths)) {
    const entry = routeMap.prefixes[prefixOf(p)];
    const fn = entry && entry.target === 'lambda' ? entry.fn : undefined;
    for (const [method, op] of Object.entries(item)) {
      if (method === 'options') {
        const hit = resolveRoute(lambdaSpec, 'options', p);
        const kept = allowHeadersOf(hit?.op);
        if (!hit || integrationOf(hit.op).type !== 'mock') { problems.push(`OPTIONS ${p}: no preflight mock`); continue; }
        const lost = allowHeadersOf(op).filter((h) => !kept.includes(h));
        if (lost.length) problems.push(`OPTIONS ${p}: preflight on ${hit.path} no longer allows ${lost.join(', ')}`);
        continue;
      }
      if (!isOp(method) || !fn) continue;
      expectOp('spec', method, p, fn, hasAuthorizer(op));
    }
  }
  for (const [p, a] of Object.entries(additions.paths)) for (const m of a.methods) expectOp('addition', m, p, a.fn, true);
  for (const r of routes) {
    const fn = SERVICE_FUNCTION[r.service];
    if (!fn) continue;
    const hit = resolveRoute(lambdaSpec, r.method, r.path);
    if (!hit && exempt.has(r.path)) continue;
    if (!hit) { problems.push(`controller ${r.method} ${r.path} (${r.sourceFile}): not reachable`); continue; }
    if (fnOf(hit.op) !== fn) problems.push(`controller ${r.method} ${r.path} (${r.sourceFile}): lands on ${methodLabel(hit.method)} ${hit.path} (${fnOf(hit.op)}), expected ${fn}`);
  }
  return problems;
}

export function resourceNodeCount(paths: Iterable<string>): number {
  const nodes = new Set<string>(['/']);
  for (const p of paths) {
    const segs = p.replace(/^\/+/, '').split('/');
    for (let i = 1; i <= segs.length; i++) nodes.add(segs.slice(0, i).join('/'));
  }
  return nodes.size;
}

// ============================================
// Main
// ============================================

function main(): number {
  const readJson = <T>(p: string): T => JSON.parse(fs.readFileSync(p, 'utf8')) as T;
  const source = readJson<SpecDoc>(OPENAPI_PATH);
  const additions = readJson<{ paths: Record<string, { fn: string; methods: string[] }> }>(ADDITIONS_PATH);
  const specArg = process.argv.indexOf('--spec');
  const lambdaSpecPath = specArg > 0 ? path.resolve(process.argv[specArg + 1]) : LAMBDA_SPEC_PATH;
  const lambdaSpec = readJson<SpecDoc>(lambdaSpecPath);
  const routeMap = readJson<RouteMap>(ROUTE_MAP_PATH);

  const routes: ControllerRoute[] = [];
  for (const dir of CONTROLLER_DIRS) for (const file of findControllerFiles(dir)) routes.push(...parseController(file));
  routes.push(...parseAnalyticsRouterSource(fs.readFileSync(ANALYTICS_ROUTER_PATH, 'utf8')));
  const ownership = ownershipIndex(routes);
  const methodOwnership = methodOwnershipIndex(routes);

  // Spec surface = API-A's paths + API-B-only additions.
  const surface: SpecDoc = { paths: { ...source.paths } };
  for (const [p, a] of Object.entries(additions.paths)) {
    surface.paths[p] = { ...(surface.paths[p] ?? {}), ...Object.fromEntries(a.methods.map((m) => [m, {}])) };
  }
  const surfacePaths = new Set(Object.keys(surface.paths));

  let failed = false;
  const report = (title: string, problems: string[]) => {
    if (problems.length === 0) { console.log(`OK   ${title}`); return; }
    failed = true;
    console.error(`FAIL ${title} — ${problems.length} problem(s):`);
    for (const p of problems) console.error(`  - ${p}`);
  };

  // Quota gate on the larger surface (API-B carries the additions).
  const APIGW_RESOURCE_QUOTA = 600;
  const nodeCount = resourceNodeCount(Object.keys(lambdaSpec.paths));
  console.log(`API Gateway resource nodes: ${nodeCount}/${APIGW_RESOURCE_QUOTA} (quota L-01C8A9E0)`);
  if (nodeCount > APIGW_RESOURCE_QUOTA * 0.9) {
    console.error(`\nFATAL: ${nodeCount} API GW resource nodes exceeds 90% of the ${APIGW_RESOURCE_QUOTA} quota. Request an increase (L-01C8A9E0) before merging more routes.`);
    return 1;
  }
  console.log(`checked ${routes.length} routes (${routes.filter((r) => r.service !== 'analytics').length} controller + ${routes.filter((r) => r.service === 'analytics').length} analytics) against ${surfacePaths.size} spec paths (${Object.keys(source.paths).length} API-A + ${Object.keys(additions.paths).length} API-B additions); API-B spec ${Object.keys(lambdaSpec.paths).length} paths\n`);

  const missing = checkNestToSpec(routes, surface);
  report('(1) every controller METHOD + path is in the spec surface', missing.map((m) => `${m.path}  [${m.routes.map((r) => `${r.method} ${r.sourceFile}`).join('; ')}]`));
  if (missing.length) console.error(`     fix: add the operation to server/lib/tenant-api-prod.json (operator-facing) or tenant-api-additions.json (API-B only), then npm run openapi:generate; or exempt it in EXEMPT_PATHS with a reason.`);
  report('(2) every API-B operation targets the function that owns the path', checkSpecToFunction(lambdaSpec, ownership));
  report('(3) no VPC-link residue on Lambda-targeted operations', checkNoResidue(lambdaSpec, routeMap));
  report('(4) every spec METHOD + path has a controller or analytics route', checkSpecToNest(surface, methodOwnership));
  report('(5) every exempt (not in spec) route has an app-level gate', checkExemptGates(routes));
  report(`(6) replay: every spec operation, preflight and controller route resolves on ${path.relative(process.cwd(), lambdaSpecPath)} to the same function and authorizer`, checkReplay(lambdaSpec, source, additions, routeMap, routes));

  if (!failed) console.log('\nOK — routing contract holds (Nest ⇄ spec ⇄ function).');
  return failed ? 1 : 0;
}

if (require.main === module) process.exit(main());
