import { claimsFromAuthorizer, AuthorizationError } from './jwt-claims';

const context = {
  principalId: 'user-a',
  sub: 'user-a',
  tenantId: 'tenant-1',
  email: 'user@x.com',
  userRole: 'TenantAdmin',
  tenantTier: 'BASIC',
};

describe('claimsFromAuthorizer', () => {
  it('reads the verified claims the authorizer passes in its context', () => {
    expect(claimsFromAuthorizer(context)).toEqual({
      userId: 'user-a',
      tenantId: 'tenant-1',
      email: 'user@x.com',
      globalRole: 'TenantAdmin',
      tenantTier: 'BASIC',
    });
  });

  it('falls back to principalId for the user id', () => {
    const { sub: _sub, ...noSub } = context;
    expect(claimsFromAuthorizer(noSub).userId).toBe('user-a');
  });

  it('defaults role and tier, and an absent email to empty', () => {
    expect(claimsFromAuthorizer({ sub: 'u', tenantId: 't' })).toEqual({
      userId: 'u',
      tenantId: 't',
      email: '',
      globalRole: 'TenantUser',
      tenantTier: 'BASIC',
    });
  });

  it('refuses a request without authorizer context', () => {
    expect(() => claimsFromAuthorizer(undefined)).toThrow(AuthorizationError);
    expect(() => claimsFromAuthorizer(null)).toThrow(/Missing authorizer context/);
  });

  it('refuses context without sub or tenantId', () => {
    expect(() => claimsFromAuthorizer({ tenantId: 't' })).toThrow(/sub/);
    expect(() => claimsFromAuthorizer({ sub: 'u' })).toThrow(/tenantId/);
  });

  it('ignores the Authorization header entirely', () => {
    expect(() => claimsFromAuthorizer({ Authorization: 'Bearer x.y.z' } as never)).toThrow(AuthorizationError);
  });
});
