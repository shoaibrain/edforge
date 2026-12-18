import { generateLambdaSpec, render, unionAllowHeaders, BINARY_MEDIA_TYPES, GREEDY, type Spec, type RouteMap, type Additions } from './generate-lambda-spec';

const ANY = 'x-amazon-apigateway-any-method';
const httpProxy = (uri: string, extra: Record<string, unknown> = {}) => ({
  type: 'http_proxy',
  connectionId: '{{connection_id}}',
  httpMethod: 'ANY',
  uri: `{{integration_uri}}${uri}`,
  requestParameters: { 'integration.request.header.tenantPath': 'context.authorizer.tenantPath', ...extra },
  connectionType: 'VPC_LINK',
  passthroughBehavior: 'when_no_match',
});
const security = [{ sharedApigatewayTenantApiAuthorizer: [] }];
const STD_HEADERS = "'Content-Type,Authorization,X-Request-Id'";
const options = (params?: string[], headers = STD_HEADERS) => ({
  consumes: ['application/json'],
  ...(params ? { parameters: params.map((name) => ({ name, in: 'path', required: true, type: 'string' })) } : {}),
  responses: { '204': { description: '204 response' } },
  'x-amazon-apigateway-integration': {
    type: 'mock',
    responses: { default: { statusCode: '204', responseParameters: {
      'method.response.header.Access-Control-Allow-Methods': "'GET,PATCH,OPTIONS'",
      'method.response.header.Access-Control-Allow-Headers': headers,
    } } },
    passthroughBehavior: 'when_no_match',
  },
});
const tenantPath = { name: 'tenantPath', in: 'header', required: true, type: 'string' };
const op = (p: string, params: string[] = [], authorized = true) => ({
  parameters: [tenantPath, ...params.map((name) => ({ name, in: 'path', required: true, type: 'string' }))],
  responses: {},
  ...(authorized ? { security } : {}),
  'x-amazon-apigateway-integration': httpProxy(p),
});

const fixture = (): Spec => ({
  swagger: '2.0',
  info: { version: '{{version}}', title: '{{API_TITLE}}' },
  basePath: '/{{stage}}',
  paths: {
    '/': { options: options() },
    '/schools/{schoolId}': { get: op('/schools/{schoolId}', ['schoolId']), options: options(['schoolId']) },
    '/schools/{schoolId}/roles': { get: op('/schools/{schoolId}/roles', ['schoolId']), options: options(['schoolId'], "'Content-Type,Authorization,X-Request-Id,X-Role-Context'") },
    '/academics/flags/my': { get: op('/academics/flags/my'), options: options() },
    '/auth/login': { post: op('/auth/login', [], false), options: options() },
    '/auth/me': { get: op('/auth/me'), options: options() },
    '/finance/schools/{schoolId}/invoices': { get: op('/finance/schools/{schoolId}/invoices', ['schoolId']), options: options(['schoolId'], "'content-type,Authorization,Idempotency-Key'") },
  },
});
const routeMap: RouteMap = { prefixes: {
  '': { target: 'lambda', fn: 'identityFn' },
  schools: { target: 'lambda', fn: 'identityFn' },
  auth: { target: 'lambda', fn: 'identityFn' },
  academics: { target: 'lambda', fn: 'academicsFn' },
  finance: { target: 'lambda', fn: 'financeFn' },
} };
const additions: Additions = { paths: {
  '/analytics/tenants/{tenantId}': { fn: 'analyticsFn', methods: ['get'] },
  '/internal/webhooks/enrollment-completed': { fn: 'financeFn', methods: ['post'] },
  '/internal/academic-years/{yearId}/enrollments-closed': { fn: 'identityFn', methods: ['post'] },
} };
const integ = (o: Record<string, unknown>) => o['x-amazon-apigateway-integration'] as { type: string; uri: string; responses?: { default: { responseParameters: Record<string, string> } } };
const header = (o: Record<string, unknown>, h: string) => integ(o).responses!.default.responseParameters[`method.response.header.Access-Control-Allow-${h}`];

describe('generateLambdaSpec: catch-all per prefix (quota L-01C8A9E0)', () => {
  const out = generateLambdaSpec(fixture(), routeMap, additions);

  it('collapses an all-authorized, one-function prefix to /{prefix} and /{prefix}/{proxy+}', () => {
    expect(Object.keys(out.paths).filter((p) => p.startsWith('/schools'))).toEqual(['/schools', `/schools/${GREEDY}`]);
    expect(Object.keys(out.paths).filter((p) => p.startsWith('/finance'))).toEqual(['/finance', `/finance/${GREEDY}`]);
    expect(Object.keys(out.paths).filter((p) => p.startsWith('/analytics'))).toEqual(['/analytics', `/analytics/${GREEDY}`]);
    for (const p of ['/schools', `/schools/${GREEDY}`]) {
      const any = out.paths[p][ANY];
      expect(any.security).toEqual(security);
      expect(integ(any)).toEqual({
        type: 'aws_proxy',
        httpMethod: 'POST',
        uri: 'arn:aws:apigateway:{{region}}:lambda:path/2015-03-31/functions/arn:aws:lambda:{{region}}:{{account_id}}:function:${stageVariables.identityFn}/invocations',
        passthroughBehavior: 'when_no_match',
      });
      expect(Object.keys(out.paths[p]).sort()).toEqual(['options', ANY].sort());
    }
    expect(out.paths[`/schools/${GREEDY}`][ANY].parameters).toEqual([{ name: 'proxy', in: 'path', required: true, type: 'string' }]);
    expect(out.paths['/schools'][ANY].parameters).toBeUndefined();
    expect(integ(out.paths[`/finance/${GREEDY}`][ANY]).uri).toContain('${stageVariables.financeFn}');
  });

  it('keeps a prefix with a public operation explicit, the public operation without the authorizer', () => {
    expect(Object.keys(out.paths).filter((p) => p.startsWith('/auth'))).toEqual(['/auth/login', '/auth/me']);
    const post = out.paths['/auth/login'].post;
    expect(post.security).toBeUndefined();
    expect(integ(post).type).toBe('aws_proxy');
    expect(JSON.stringify(post)).not.toMatch(/VPC_LINK|connectionId|tenantPath|requestParameters|integration_uri/);
    expect(out.paths['/auth/me'].get.security).toEqual(security);
    expect(out.paths['/auth/login'].options).toEqual(fixture().paths['/auth/login'].options);
  });

  it('keeps a prefix served by two functions explicit, and the root explicit', () => {
    expect(Object.keys(out.paths).filter((p) => p.startsWith('/internal')).sort()).toEqual([
      '/internal/academic-years/{yearId}/enrollments-closed', '/internal/webhooks/enrollment-completed',
    ]);
    const hook = out.paths['/internal/webhooks/enrollment-completed'];
    expect(hook.post.security).toEqual(security);
    expect(integ(hook.post).uri).toContain('${stageVariables.financeFn}');
    expect(header(hook.options, 'Methods')).toBe("'POST,OPTIONS'");
    expect(out.paths['/'].options).toEqual(fixture().paths['/'].options);
  });

  it('answers preflight on the catch-all with every method and the union of every source preflight header', () => {
    const preflight = out.paths[`/schools/${GREEDY}`].options;
    expect(integ(preflight).type).toBe('mock');
    expect(preflight.security).toBeUndefined();
    expect(preflight.parameters).toEqual([{ name: 'proxy', in: 'path', required: true, type: 'string' }]);
    expect(header(preflight, 'Methods')).toBe("'GET,POST,PUT,PATCH,DELETE,OPTIONS,HEAD'");
    expect(header(preflight, 'Headers')).toBe("'Content-Type,Authorization,X-Request-Id,X-Role-Context,Idempotency-Key'");
    expect(unionAllowHeaders(fixture())).toEqual(['Content-Type', 'Authorization', 'X-Request-Id', 'X-Role-Context', 'Idempotency-Key']);
  });

  it('declares the binary media types at the root and keeps the placeholders', () => {
    expect(out['x-amazon-apigateway-binary-media-types']).toEqual(BINARY_MEDIA_TYPES);
    expect(out.info).toEqual({ version: '{{version}}', title: '{{API_TITLE}}' });
    expect(out.basePath).toBe('/{{stage}}');
  });

  it('leaves no http_proxy and no operation outside a known stage variable', () => {
    for (const item of Object.values(out.paths)) {
      for (const [m, o] of Object.entries(item)) {
        if (m === 'options') expect(integ(o).type).toBe('mock');
        else expect(integ(o).uri).toMatch(/\$\{stageVariables\.(identityFn|academicsFn|financeFn|analyticsFn)\}/);
      }
    }
  });

  it('is deterministic and idempotent', () => {
    expect(render(generateLambdaSpec(fixture(), routeMap, additions))).toBe(render(out));
  });

  it('fails on an unmapped prefix, an unknown function, the VPC link, an overlapping addition, a bad method', () => {
    const noMap: RouteMap = { prefixes: { ...routeMap.prefixes } };
    delete noMap.prefixes['schools'];
    expect(() => generateLambdaSpec(fixture(), noMap, additions)).toThrow(/no entry for prefix "schools"/);
    expect(() => generateLambdaSpec(fixture(), { prefixes: { ...routeMap.prefixes, schools: { target: 'lambda', fn: 'nopeFn' } } }, additions)).toThrow(/unknown function "nopeFn"/);
    expect(() => generateLambdaSpec(fixture(), { prefixes: { ...routeMap.prefixes, finance: { target: 'vpclink' } } }, additions)).toThrow(/VPC link/);
    expect(() => generateLambdaSpec(fixture(), routeMap, { paths: { '/auth/login': { fn: 'identityFn', methods: ['post'] } } })).toThrow(/already exists/);
    expect(() => generateLambdaSpec(fixture(), routeMap, { paths: { '/x': { fn: 'identityFn', methods: ['fetch'] } } })).toThrow(/invalid method/);
  });
});
