/// <reference types="node" />
/**
 * The runtime dev-tenant guard for the HTTP-only suites: before anything is
 * written, read the token's tenant and refuse unless it is tagged
 * `internal-dev` (or `internal-dev-rehearsal`) and `CONFIRM_TENANT` names it
 * exactly. Same rule as `assertTestTenant` in qa-harness.ts.
 */
import { Api, assertTestTenant, ok, tenantOfToken, type FetchLike } from './qa-harness';

const defaultFetch: FetchLike = async (url, init) => {
  const res = await fetch(url, init);
  return { status: res.status, text: () => res.text() };
};

/** Exits the process (code 2) when the tenant is not a confirmed dev tenant. */
export async function requireDevTenant(
  baseUrl: string,
  token: string,
  confirm: string | undefined = process.env.CONFIRM_TENANT,
  fetchImpl: FetchLike = defaultFetch,
): Promise<void> {
  try {
    // Some scripts hold the header value; Api adds its own `Bearer `.
    const api = new Api(fetchImpl, baseUrl, token.replace(/^Bearer\s+/i, ''));
    const tenant = await api.get<{ name?: string; tenantTag?: string }>(`/tenants/${tenantOfToken(token)}`);
    assertTestTenant(ok(tenant) ? tenant.body : undefined, confirm);
  } catch (err) {
    console.error(`${(err as Error).message}. Set CONFIRM_TENANT to the dev tenant's name; this suite runs on the dev tenant only (README.md).`);
    process.exit(2);
  }
}
