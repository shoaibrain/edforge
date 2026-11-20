import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * CORE-5.B08 — the tenant of the job the current call runs for. Only the
 * jobs entry (`jobs/identity-jobs.ts`) sets it, after verifying the signed
 * job context; the HTTP entry never does. Inside it, `getClient` vends a
 * session tagged with that tenant instead of one from the caller's token.
 */
const scope = new AsyncLocalStorage<{ tenantId: string }>();

export function runAsJob<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  return scope.run({ tenantId }, fn);
}

export function jobTenant(): string | undefined {
  return scope.getStore()?.tenantId;
}
