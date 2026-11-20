import * as fs from 'fs';
import * as path from 'path';

/**
 * CORE-8.B06: `POST /users` honours `Idempotency-Key`, so its preflight on
 * API-B must allow the header, or the browser drops the request. Checked on
 * the deployed (generated) spec.
 */
type Spec = { paths: Record<string, { options?: { 'x-amazon-apigateway-integration'?: { responses?: { default?: { responseParameters?: Record<string, string> } } } } }> };
const spec = JSON.parse(fs.readFileSync(path.join(__dirname, 'tenant-api-lambda.json'), 'utf8')) as Spec;
const allowHeaders = (p: string) =>
  spec.paths[p].options?.['x-amazon-apigateway-integration']?.responses?.default?.responseParameters?.['method.response.header.Access-Control-Allow-Headers'] ?? '';

describe('API-B preflight allows Idempotency-Key on POST /users (CORE-8.B06)', () => {
  it('the /users preflight allows it', () => {
    expect(allowHeaders('/users').split(/[',]/)).toContain('Idempotency-Key');
  });
});
