import * as fs from 'fs';
import * as path from 'path';

/**
 * CORE-4.B08: the academics routes honour `X-Role-Context` (4.B09), so every
 * academics preflight on API-B must allow the header, or the browser drops
 * the real request. Checked on the deployed (generated) spec, which is where
 * a new academics route would arrive without it.
 */
type Spec = { paths: Record<string, { options?: { 'x-amazon-apigateway-integration'?: { responses?: { default?: { responseParameters?: Record<string, string> } } } } }> };
const spec = JSON.parse(fs.readFileSync(path.join(__dirname, 'tenant-api-lambda.json'), 'utf8')) as Spec;
const allowHeaders = (p: string) =>
  spec.paths[p].options?.['x-amazon-apigateway-integration']?.responses?.default?.responseParameters?.['method.response.header.Access-Control-Allow-Headers'] ?? '';

describe('API-B preflight allows X-Role-Context on academics routes (CORE-4.B08)', () => {
  const academics = Object.keys(spec.paths).filter((p) => p.startsWith('/academics'));

  it('every academics path has a preflight that allows it', () => {
    expect(academics.length).toBeGreaterThan(0);
    expect(academics.filter((p) => !allowHeaders(p).split(/[',]/).includes('X-Role-Context'))).toEqual([]);
  });
});
