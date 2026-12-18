import * as fs from 'fs';
import * as path from 'path';
import {
  checkExemptGates, checkNestToSpec, checkNoResidue, checkReplay, resolveRoute, checkSpecToFunction, checkSpecToNest, methodOwnershipIndex, ownershipIndex,
  parseAnalyticsRouterSource, parseControllerSource, resourceNodeCount, type ControllerRoute,
} from './check-route-drift';

const REPO = path.resolve(__dirname, '..');
const r = (service: string, method: string, p: string): ControllerRoute => ({ sourceFile: `${service}.controller.ts`, service, method, path: p });
const lambdaOp = (fn: string) => ({ responses: {}, 'x-amazon-apigateway-integration': { type: 'aws_proxy', httpMethod: 'POST', uri: `arn:aws:apigateway:{{region}}:lambda:path/2015-03-31/functions/arn:aws:lambda:{{region}}:{{account_id}}:function:\${stageVariables.${fn}}/invocations` } });
const vpcOp = () => ({ parameters: [{ name: 'tenantPath', in: 'header' }], 'x-amazon-apigateway-integration': { type: 'http_proxy', connectionType: 'VPC_LINK', connectionId: '{{connection_id}}', uri: '{{integration_uri}}/x', requestParameters: {} } });
const optionsOp = () => ({ 'x-amazon-apigateway-integration': { type: 'mock' } });
const routeMap = { prefixes: { schools: { target: 'lambda' as const, fn: 'identityFn' }, academics: { target: 'lambda' as const, fn: 'academicsFn' }, finance: { target: 'vpclink' as const }, analytics: { target: 'lambda' as const, fn: 'analyticsFn' } } };

describe('route sources', () => {
  it('parses controllers with their owning service and binds methods to the nearest @Controller', () => {
    const src = `@Controller('schools/:schoolId') class A { @Get(':id') a() {} @Post() b() {} }\n@Controller('admin') class B { @Delete('x') c() {} }`;
    const routes = parseControllerSource(src, 'microservices/identity/src/a.controller.ts', 'identity');
    expect(routes.map((x) => `${x.method} ${x.path}`)).toEqual(['GET /schools/{schoolId}/{id}', 'POST /schools/{schoolId}', 'DELETE /admin/x']);
    expect(routes.every((x) => x.service === 'identity')).toBe(true);
  });

  it('parses the real analytics router into five GET routes', () => {
    const routes = parseAnalyticsRouterSource(fs.readFileSync(path.join(REPO, 'server/lib/analytics/lambda/api/router.ts'), 'utf8'));
    expect(routes.map((x) => x.path).sort()).toEqual([
      '/analytics/fleet', '/analytics/me/session-history', '/analytics/tenants/{param}',
      '/analytics/tenants/{param}/adoption-report', '/analytics/tenants/{param}/export-csv-url',
    ]);
    expect(routes.every((x) => x.method === 'GET' && x.service === 'analytics')).toBe(true);
  });
});

describe('check (1) Nest → spec surface', () => {
  it('reports a controller route absent from the surface, matching by shape, honouring exemptions', () => {
    const routes = [r('identity', 'GET', '/schools/{schoolId}'), r('finance', 'GET', '/finance/x'), r('identity', 'GET', '/auth/health')];
    const missing = checkNestToSpec(routes, new Set(['/schools/{id}']), new Set(['/auth/health']));
    expect(missing.map((m) => m.path)).toEqual(['/finance/x']);
  });

  it('flags a controller HTTP method missing from a path that exists in the spec (#1558)', () => {
    const routes = [r('identity', 'PUT', '/schools/{schoolId}/terms/{termId}'), r('identity', 'DELETE', '/schools/{schoolId}/terms/{termId}')];
    const surface = { paths: { '/schools/{id}/terms/{tid}': { put: {}, options: optionsOp() } } };
    const missing = checkNestToSpec(routes, surface, new Set());
    expect(missing).toHaveLength(1);
    expect(missing[0].routes.map((x) => x.method)).toEqual(['DELETE']);
  });
});

describe('check (2) spec → function', () => {
  const ownership = ownershipIndex([r('identity', 'GET', '/schools/{id}'), r('academics', 'GET', '/academics/students'), r('finance', 'GET', '/finance/invoices'), r('analytics', 'GET', '/analytics/fleet')]);
  it('passes when every operation targets its owner and VPC-link operations belong to finance', () => {
    const spec = { paths: { '/schools/{schoolId}': { get: lambdaOp('identityFn'), options: optionsOp() }, '/academics/students': { get: lambdaOp('academicsFn') }, '/finance/invoices': { get: vpcOp() }, '/analytics/fleet': { get: lambdaOp('analyticsFn') } } };
    expect(checkSpecToFunction(spec, ownership)).toEqual([]);
  });
  it('flags the wrong function, an unowned path and a VPC-link operation not owned by finance', () => {
    const spec = { paths: { '/schools/{schoolId}': { get: lambdaOp('academicsFn') }, '/nobody': { get: lambdaOp('identityFn') }, '/academics/students': { get: vpcOp() } } };
    const problems = checkSpecToFunction(spec, ownership);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toMatch(/targets academicsFn but the controller lives in the identityFn service/);
    expect(problems[1]).toMatch(/no controller declares/);
    expect(problems[2]).toMatch(/on the VPC link .* but owned by academicsFn/);
  });
});

describe('check (3) no residue', () => {
  it('flags VPC-link residue on a Lambda prefix and a non-http_proxy op on a VPC-link prefix', () => {
    const dirty = { ...lambdaOp('identityFn'), parameters: [{ name: 'tenantPath', in: 'header' }] };
    const spec = { paths: { '/schools/a': { get: dirty, options: optionsOp() }, '/finance/x': { get: lambdaOp('financeFn') }, '/academics/y': { get: lambdaOp('academicsFn') } } };
    const problems = checkNoResidue(spec, routeMap);
    expect(problems).toEqual([
      'GET /schools/a: residue "tenantPath" on a Lambda-targeted operation',
      'GET /finance/x: VPC-link prefix but integration is aws_proxy',
    ]);
  });
});

describe('check (4) spec → Nest', () => {
  it('flags a spec path nobody declares and ignores OPTIONS-only paths', () => {
    const ownership = ownershipIndex([r('identity', 'GET', '/schools/{id}')]);
    const surface = { paths: { '/': { options: optionsOp() }, '/schools/{schoolId}': { get: {} }, '/ghost': { get: {} } } };
    expect(checkSpecToNest(surface, ownership)).toEqual(['/ghost: in the spec but no controller or analytics route declares it']);
  });

  it('flags a spec HTTP method with no controller handler on an otherwise-handled path (#1558)', () => {
    const ownership = methodOwnershipIndex([r('identity', 'PUT', '/schools/{schoolId}/grading-periods/{termId}')]);
    const surface = {
      paths: {
        '/schools/{schoolId}/grading-periods/{termId}': { put: {}, delete: {}, options: optionsOp() },
      },
    };
    expect(checkSpecToNest(surface, ownership, new Set())).toEqual([
      'DELETE /schools/{schoolId}/grading-periods/{termId}: in the spec but no controller or analytics route declares it',
    ]);
  });
});

describe('quota gate', () => {
  it('counts one node per unique segment prefix plus the root', () => {
    expect(resourceNodeCount(['/a/b', '/a/c', '/d'])).toBe(5);
  });
});

describe('repo lockstep (C2.1/C2.3)', () => {
  it('the /internal additions are exactly the controller routes under /internal, each targeting its owning service', () => {
    const additions = JSON.parse(fs.readFileSync(path.join(REPO, 'server/lib/tenant-api-additions.json'), 'utf8')) as { paths: Record<string, { fn: string; methods: string[] }> };
    const found: Record<string, { fn: string; methods: string[] }> = {};
    const fnOf: Record<string, string> = { identity: 'identityFn', academics: 'academicsFn', finance: 'financeFn' };
    for (const svc of ['identity', 'academics', 'finance']) {
      const dir = path.join(REPO, 'server/application/microservices', svc, 'src');
      const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (e.name === 'node_modules' || e.name === 'dist' ? [] : walk(path.join(d, e.name))) : e.name.endsWith('.controller.ts') ? [path.join(d, e.name)] : []);
      for (const f of walk(dir)) {
        for (const rt of parseControllerSource(fs.readFileSync(f, 'utf8'), path.relative(REPO, f), svc)) {
          if (!rt.path.startsWith('/internal/')) continue;
          found[rt.path] ??= { fn: fnOf[svc], methods: [] };
          found[rt.path].methods.push(rt.method.toLowerCase());
        }
      }
    }
    const ours = Object.fromEntries(Object.entries(additions.paths).filter(([p]) => p.startsWith('/internal/')).map(([p, a]) => [p, { fn: a.fn, methods: [...a.methods].sort() }]));
    const theirs = Object.fromEntries(Object.entries(found).map(([p, a]) => [p, { fn: a.fn, methods: [...a.methods].sort() }]));
    expect(ours).toEqual(theirs);
  });
});

describe('(5) checkExemptGates', () => {
  const src = (files: Record<string, string>) => (f: string) => files[f] ?? '';
  const routes = [r('academics', 'GET', '/hidden'), r('academics', 'PUT', '/hidden')];

  it('passes when the owning controller applies the named guard', () => {
    const read = src({ 'academics.controller.ts': "@Controller('x')\n@UseGuards(JwtAuthGuard, HiddenFlagGuard)\nexport class X {}" });
    expect(checkExemptGates(routes, { '/hidden': 'HiddenFlagGuard' }, read)).toEqual([]);
  });

  it('fails when the guard is only mentioned, not applied', () => {
    const read = src({ 'academics.controller.ts': "import { HiddenFlagGuard } from './g';\n@UseGuards(JwtAuthGuard)\nexport class X {}" });
    expect(checkExemptGates(routes, { '/hidden': 'HiddenFlagGuard' }, read)).toHaveLength(2);
  });

  it('accepts an explicit reason and flags an entry no controller declares', () => {
    expect(checkExemptGates(routes, { '/hidden': 'accepted: harmless probe' }, src({}))).toEqual([]);
    expect(checkExemptGates(routes, { '/gone': 'HiddenFlagGuard' }, src({}))).toEqual(['/gone: exempt but no controller declares it; remove the entry']);
  });

  it('holds for the real exempt list', () => {
    const read = (f: string) => fs.readFileSync(path.join(REPO, f), 'utf8');
    const live = [
      ...['/messages/guardians/absence', '/messages/guardians/absence/template', '/messages/guardians/absence/{sendId}', '/messages/consents']
        .map((p) => ({ sourceFile: 'server/application/microservices/academics/src/messaging/guardian-messages.controller.ts', service: 'academics', method: 'GET', path: p })),
    ];
    expect(checkExemptGates(live, undefined, read)).toEqual([]);
  });
});

describe('(6) resolveRoute + checkReplay: the catch-all layout serves what the explicit layout served', () => {
  const ANY = 'x-amazon-apigateway-any-method';
  const auth = [{ sharedApigatewayTenantApiAuthorizer: [] }];
  const mock = (headers: string) => ({ 'x-amazon-apigateway-integration': { type: 'mock', responses: { default: { responseParameters: { 'method.response.header.Access-Control-Allow-Headers': headers } } } } });
  const fnOp = (fn: string, authorized = true) => ({ ...lambdaOp(fn), ...(authorized ? { security: auth } : {}) });
  const source = { paths: {
    '/schools/{schoolId}': { get: { security: auth }, options: mock("'Content-Type,X-Role-Context'") },
    '/tenants/lookup': { get: {}, options: mock("'Content-Type'") },
  } };
  const routeMap = { prefixes: { schools: { target: 'lambda' as const, fn: 'identityFn' }, tenants: { target: 'lambda' as const, fn: 'identityFn' } } };
  const additions = { paths: { '/analytics/fleet': { fn: 'analyticsFn', methods: ['get'] } } };
  const deployed = () => ({ paths: {
    '/schools': { [ANY]: fnOp('identityFn'), options: mock("'Content-Type,X-Role-Context'") },
    '/schools/{proxy+}': { [ANY]: fnOp('identityFn'), options: mock("'Content-Type,X-Role-Context'") },
    '/tenants/lookup': { get: fnOp('identityFn', false), options: mock("'Content-Type'") },
    '/tenants/{tenantId}': { get: fnOp('identityFn') },
    '/analytics/{proxy+}': { [ANY]: fnOp('analyticsFn'), options: mock("'Content-Type'") },
  } as Record<string, Record<string, Record<string, unknown>>> });
  const routes = [r('identity', 'GET', '/schools/{schoolId}'), r('identity', 'GET', '/tenants/lookup')];

  it('prefers a static segment, then a variable, then the greedy child; ANY never answers OPTIONS', () => {
    const spec = deployed();
    expect(resolveRoute(spec, 'GET', '/tenants/lookup')?.path).toBe('/tenants/lookup');
    expect(resolveRoute(spec, 'GET', '/tenants/{id}')?.path).toBe('/tenants/{tenantId}');
    expect(resolveRoute(spec, 'DELETE', '/schools/{id}/a/b')).toMatchObject({ path: '/schools/{proxy+}', method: ANY });
    expect(resolveRoute(spec, 'POST', '/schools')).toMatchObject({ path: '/schools', method: ANY });
    expect(resolveRoute(spec, 'OPTIONS', '/schools/{id}')?.method).toBe('options');
    expect(resolveRoute(spec, 'POST', '/tenants/lookup')).toBeUndefined();
    expect(resolveRoute(spec, 'GET', '/nope/x')).toBeUndefined();
  });

  it('passes when function, authorizer and preflight headers all carry over', () => {
    expect(checkReplay(deployed(), source, additions, routeMap, routes, new Set())).toEqual([]);
  });

  it('fails when a public route picks up the authorizer, a route moves function, or a preflight loses a header', () => {
    const spec = deployed();
    spec.paths['/tenants/lookup'].get = fnOp('identityFn', true);
    spec.paths['/schools/{proxy+}'][ANY] = fnOp('financeFn');
    spec.paths['/schools/{proxy+}'].options = mock("'Content-Type'");
    const problems = checkReplay(spec, source, additions, routeMap, routes, new Set());
    expect(problems).toEqual(expect.arrayContaining([
      expect.stringMatching(/^spec GET \/tenants\/lookup: .*with the authorizer, expected without/),
      expect.stringMatching(/^spec GET \/schools\/\{schoolId\}: lands on ANY \/schools\/\{proxy\+\} \(financeFn\), expected identityFn/),
      expect.stringMatching(/^OPTIONS \/schools\/\{schoolId\}: .*no longer allows x-role-context/),
      expect.stringMatching(/^controller GET \/schools\/\{schoolId\}/),
    ]));
  });

  it('fails when a public route falls into a catch-all, which would put it behind the authorizer', () => {
    const spec = deployed();
    delete spec.paths['/tenants/lookup'];
    delete spec.paths['/tenants/{tenantId}'];
    spec.paths['/tenants/{proxy+}'] = { [ANY]: fnOp('identityFn'), options: mock("'Content-Type'") };
    expect(checkReplay(spec, source, additions, routeMap, routes, new Set())).toContain('spec GET /tenants/lookup: lands on ANY /tenants/{proxy+} with the authorizer, expected without');
  });

  it('checks an ANY catch-all against every controller under its prefix (check 2)', () => {
    const spec = { paths: { '/schools/{proxy+}': { [ANY]: fnOp('financeFn') } } };
    expect(checkSpecToFunction(spec, ownershipIndex([r('identity', 'GET', '/schools/{id}')]))).toEqual(['ANY /schools/{proxy+}: targets financeFn but /schools routes live in identityFn']);
    expect(checkSpecToFunction({ paths: { '/schools/{proxy+}': { [ANY]: fnOp('identityFn', false) } } }, ownershipIndex([r('identity', 'GET', '/schools/{id}')]))).toEqual(['ANY /schools/{proxy+}: catch-all without the authorizer']);
  });

  it('holds for the committed spec, the contract and the real controllers', () => {
    const read = (f: string) => JSON.parse(fs.readFileSync(path.join(REPO, f), 'utf8'));
    const lambda = read('server/lib/tenant-api-lambda.json');
    expect(Object.keys(lambda.paths).length).toBeLessThan(100);
    expect(checkReplay(lambda, read('server/lib/tenant-api-prod.json'), read('server/lib/tenant-api-additions.json'), read('server/lib/route-map.json'), [])).toEqual([]);
  });
});

describe('(2) no explicit path under a catch-all prefix', () => {
  it('flags an explicit sibling under /{prefix}/{proxy+}', () => {
    const ANY = 'x-amazon-apigateway-any-method';
    const op = { ...lambdaOp('identityFn'), security: [{ sharedApigatewayTenantApiAuthorizer: [] }] };
    const spec = { paths: { '/schools': { [ANY]: op }, '/schools/{proxy+}': { [ANY]: op }, '/schools/{id}': { get: op } } };
    expect(checkSpecToFunction(spec, ownershipIndex([r('identity', 'GET', '/schools/{id}')]))).toContain('/schools/{id}: explicit path under the catch-all prefix /schools');
  });
});
