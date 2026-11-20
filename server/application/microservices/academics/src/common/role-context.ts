import { AsyncLocalStorage } from 'async_hooks';
import type { NextFunction, Request, Response } from 'express';

/**
 * CORE-4.B09 (GP-06): `X-Role-Context` picks which of the caller's roles at a
 * school an academics request acts in, for a person who is both staff and
 * family. The middleware keeps the header for the request so that
 * `DataScopeService` can read it without every controller passing it on.
 */
export const ROLE_CONTEXT_HEADER = 'x-role-context';
export const ROLE_CONTEXTS = ['Staff', 'Parent', 'Student'] as const;
export type RoleContext = (typeof ROLE_CONTEXTS)[number];

const store = new AsyncLocalStorage<{ roleContext?: string }>();

export function roleContextMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const raw = req.headers[ROLE_CONTEXT_HEADER];
  store.run({ roleContext: typeof raw === 'string' && raw.trim() ? raw.trim() : undefined }, next);
}

/** The header as sent on the current request, if any. */
export function requestedRoleContext(): string | undefined {
  return store.getStore()?.roleContext;
}

/** Runs `fn` as if the current request carried `roleContext` (tests, workers). */
export function runWithRoleContext<T>(roleContext: string | undefined, fn: () => T): T {
  return store.run({ roleContext }, fn);
}
