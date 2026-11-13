/**
 * Every tenant-template stack publishes its user pool and app client under
 * this SSM path; the shared tenant API authorizer reads the whole path at
 * runtime and accepts only tokens issued by one of them. A runtime read keeps
 * shared-infra-stack free of any import from the tenant stacks, which deploy
 * after it.
 */
export const TENANT_IDP_PARAMETER_PATH = '/edforge/tenant-idp/';

export const tenantIdpParameterName = (stackName: string): string => `${TENANT_IDP_PARAMETER_PATH}${stackName}`;

/** `warn` logs and counts tokens from an unexpected issuer or audience; `enforce` refuses them. */
export type AuthorizerIssuerCheck = 'warn' | 'enforce';

export function authorizerIssuerCheck(value: string | undefined): AuthorizerIssuerCheck {
  const v = (value ?? 'warn').toLowerCase();
  if (v !== 'warn' && v !== 'enforce') {
    throw new Error(`CDK_PARAM_AUTHORIZER_ISSUER_CHECK must be warn or enforce, got "${value}"`);
  }
  return v;
}
