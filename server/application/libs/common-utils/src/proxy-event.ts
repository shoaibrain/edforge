/**
 * serverless-express routes on `/${pathParameters.proxy}` whenever a `{proxy+}`
 * resource matched, which drops the prefix (`/schools/{proxy+}` would hand Nest
 * `/abc/academic-years`). API-B's catch-all prefixes need Nest to see the full
 * request path, so the proxy parameter is removed and the library falls back
 * to `event.path`.
 */
export function withFullRequestPath<T>(event: T): T {
  const params = (event as { pathParameters?: Record<string, string> | null } | null)?.pathParameters;
  if (!params || !('proxy' in params)) return event;
  const { proxy: _proxy, ...rest } = params;
  return { ...event, pathParameters: Object.keys(rest).length ? rest : null };
}
