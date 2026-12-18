import { SetMetadata, type ExecutionContext } from '@nestjs/common';

export const PUBLIC_ROUTE_KEY = 'isPublic';

/**
 * A route that API Gateway serves with no authorizer. The global guards that
 * act on a token (revoked session, plan) skip it: nothing verified the bearer
 * there, so they must not read tables with it.
 */
export const PublicRoute = () => SetMetadata(PUBLIC_ROUTE_KEY, true);

export function isPublicRoute(context: ExecutionContext): boolean {
  return [context.getHandler?.(), context.getClass?.()].some((t) => !!t && Reflect.getMetadata(PUBLIC_ROUTE_KEY, t) === true);
}
