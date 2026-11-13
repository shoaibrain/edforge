import { authorizerIssuerCheck, tenantIdpParameterName, TENANT_IDP_PARAMETER_PATH } from './tenant-idp-parameter';

describe('tenant IdP parameter', () => {
  it('names one parameter per stack under the shared path', () => {
    expect(TENANT_IDP_PARAMETER_PATH).toBe('/edforge/tenant-idp/');
    expect(tenantIdpParameterName('tenant-template-stack-basic')).toBe('/edforge/tenant-idp/tenant-template-stack-basic');
  });

  it('defaults the issuer check to warn and accepts only warn or enforce', () => {
    expect(authorizerIssuerCheck(undefined)).toBe('warn');
    expect(authorizerIssuerCheck('ENFORCE')).toBe('enforce');
    expect(() => authorizerIssuerCheck('off')).toThrow('warn or enforce');
  });
});
