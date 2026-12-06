/**
 * Cost-redesign C2.6 — service-to-service base URLs for Lambda functions.
 * `service-info.txt` declares which sibling `*_SERVICE_URL` variables each
 * service needs (using `<API_B_URL>` markers), and this helper resolves only
 * the declared keys to the API-B base URL so a service that never calls
 * another sibling does not gain an extra env var.
 */
export const SERVICE_URL_KEYS = ['IDENTITY_SERVICE_URL', 'ACADEMICS_SERVICE_URL', 'FINANCE_SERVICE_URL'] as const;

export function withApiBServiceUrls(env: Record<string, string>, apiBBaseUrl: string): Record<string, string> {
  const out = { ...env };
  for (const key of SERVICE_URL_KEYS) if (key in out) out[key] = apiBBaseUrl;
  return out;
}
