/**
 * API-B catch-all layout smoke (quota L-01C8A9E0 cutover). Read-only: GET and
 * OPTIONS only, against the internal test tenant, never pilot data.
 *
 *   API_BASE_URL=https://<api>.execute-api.<region>.amazonaws.com/<stage> \
 *   TEST_TOKEN="$(cat /tmp/test-tenant-id-token)" \
 *   APP_ORIGIN=https://<allowed app origin> \
 *   npx tsx scripts/smoke-tests/apigw-catch-all-smoke.ts
 *
 * Runs against the throwaway REST API built from the new body first, then
 * against prod after the cutover. For every catch-all prefix in the generated
 * spec it checks: a signed-in unknown path reaches the function (404 from
 * Nest, not the gateway's 403); an unsigned one stops at the authorizer
 * (401); the preflight answers 204 with the headers the app sends. Then the
 * two public routes, a real signed-in read, an unknown top-level prefix and
 * path-normalisation probes (`..`, `//`, `%2F`), which must never return 2xx.
 *
 * Exit 0 = every check passed, 1 = a check failed, 2 = missing env.
 * Prints statuses only: no token, no body beyond a 120-character excerpt.
 */
import * as fs from 'fs';
import * as path from 'path';

const base = process.env.API_BASE_URL?.replace(/\/+$/, '');
const token = process.env.TEST_TOKEN;
const origin = process.env.APP_ORIGIN;
if (!base || !token || !origin) {
  console.error('set API_BASE_URL, TEST_TOKEN and APP_ORIGIN');
  process.exit(2);
}

type Check = { name: string; ok: boolean; detail: string };
const results: Check[] = [];
const record = (name: string, ok: boolean, detail: string) => results.push({ name, ok, detail });

async function call(method: string, rawPath: string, opts: { auth?: boolean; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { Accept: 'application/json', ...(opts.headers ?? {}) };
  if (opts.auth) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${rawPath}`, { method, headers, redirect: 'manual' });
  const body = await res.text();
  return { status: res.status, body, headers: res.headers };
}

const gatewayMiss = (body: string) => /Missing Authentication Token|Invalid key=value pair/.test(body);

async function main(): Promise<number> {
  const spec = JSON.parse(fs.readFileSync(path.join(__dirname, '../../server/lib/tenant-api-lambda.json'), 'utf8')) as { paths: Record<string, unknown> };
  const prefixes = Object.keys(spec.paths).filter((p) => p.endsWith('/{proxy+}')).map((p) => p.split('/')[1]).sort();
  const probe = '__catch_all_probe__';

  for (const prefix of prefixes) {
    const signed = await call('GET', `/${prefix}/${probe}`, { auth: true });
    record(`signed-in unknown path reaches the function: /${prefix}`, signed.status === 404 && !gatewayMiss(signed.body), `${signed.status} ${signed.body.slice(0, 120)}`);

    const unsigned = await call('GET', `/${prefix}/${probe}`);
    record(`unsigned unknown path stops at the authorizer: /${prefix}`, unsigned.status === 401, `${unsigned.status}`);

    const pre = await call('OPTIONS', `/${prefix}/${probe}/x`, {
      headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,authorization,x-role-context,idempotency-key' },
    });
    const allowed = (pre.headers.get('access-control-allow-headers') ?? '').toLowerCase();
    const okHeaders = ['content-type', 'authorization', 'x-role-context', 'idempotency-key'].every((h) => allowed.includes(h));
    record(`preflight: /${prefix}`, pre.status === 204 && okHeaders && !!pre.headers.get('access-control-allow-origin'), `${pre.status} allow-headers=${allowed}`);
  }

  const lookup = await call('GET', '/tenants/lookup?subdomain=__catch_all_probe__');
  record('public GET /tenants/lookup has no authorizer', lookup.status !== 401 && lookup.status !== 403 && lookup.status < 500, `${lookup.status}`);
  const feed = await call('GET', '/calendar-feeds/__catch_all_probe__');
  record('public GET /calendar-feeds/{token} has no authorizer', feed.status !== 401 && feed.status !== 403 && feed.status < 500, `${feed.status}`);
  const inquiryForm = await call('GET', '/public-inquiries/__catch_all_probe__');
  record('public GET /public-inquiries/{token} has no authorizer', inquiryForm.status !== 401 && inquiryForm.status !== 403 && inquiryForm.status < 500, `${inquiryForm.status}`);

  const me = await call('GET', '/users/me/permissions', { auth: true });
  record('signed-in GET /users/me/permissions', me.status === 200, `${me.status}`);
  const meUnsigned = await call('GET', '/users/me/permissions');
  record('unsigned GET /users/me/permissions refused', meUnsigned.status === 401, `${meUnsigned.status}`);

  const unknownPrefix = await call('GET', `/${probe}/x`, { auth: true });
  record('unknown top-level prefix is a gateway miss', unknownPrefix.status === 403 && gatewayMiss(unknownPrefix.body), `${unknownPrefix.status}`);

  const traversal = ['/academics/../finance/x', '//academics/x', '/academics%2F..%2Ffinance/x', '/academics/%2e%2e/finance/x', '/academics/x%2F..%2F..%2Ftenants/lookup'];
  for (const p of traversal) {
    for (const auth of [true, false]) {
      const res = await call('GET', p, { auth });
      record(`normalisation probe ${p} (${auth ? 'signed' : 'unsigned'}) never 2xx`, res.status < 200 || res.status >= 300, `${res.status}`);
    }
  }

  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  [${r.detail.replace(/\s+/g, ' ')}]`);
  }
  console.log(`\n${results.length - failed}/${results.length} passed`);
  return failed ? 1 : 0;
}

main().then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
