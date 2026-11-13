import {
  isSystemAdmin,
  requireOwnTenantOrSystemAdmin,
  requireSystemAdmin,
  ForbiddenError,
} from './authz';
import type { JwtClaims } from './jwt-claims';

function mk(overrides: Partial<JwtClaims> = {}): JwtClaims {
  return {
    userId: 'user-a',
    tenantId: 'tenant-A',
    email: 'user-a@example.com',
    globalRole: 'TenantAdmin',
    tenantTier: 'BASIC',
    ...overrides,
  };
}

beforeEach(() => {
  process.env.SYSTEM_ADMIN_USER_IDS = 'sysadmin-sub, ops-sub';
});

afterEach(() => {
  delete process.env.SYSTEM_ADMIN_USER_IDS;
});

describe('isSystemAdmin', () => {
  it('true when the user id is in SYSTEM_ADMIN_USER_IDS', () => {
    expect(isSystemAdmin(mk({ userId: 'sysadmin-sub' }))).toBe(true);
    expect(isSystemAdmin(mk({ userId: 'ops-sub' }))).toBe(true);
  });
  it('false otherwise', () => {
    expect(isSystemAdmin(mk())).toBe(false);
  });
  it('an email no longer grants it (FIN-H.4)', () => {
    process.env.SYSTEM_ADMIN_USER_IDS = 'sysadmin@example.com';
    expect(isSystemAdmin(mk({ email: 'sysadmin@example.com' }))).toBe(false);
  });
  it('empty SYSTEM_ADMIN_USER_IDS → nobody is admin', () => {
    process.env.SYSTEM_ADMIN_USER_IDS = '';
    expect(isSystemAdmin(mk({ userId: 'sysadmin-sub' }))).toBe(false);
    expect(isSystemAdmin(mk({ userId: '' }))).toBe(false);
  });
});

describe('requireOwnTenantOrSystemAdmin', () => {
  it('allows same-tenant read', () => {
    expect(() => requireOwnTenantOrSystemAdmin(mk(), 'tenant-A')).not.toThrow();
  });
  it('blocks cross-tenant TenantAdmin', () => {
    expect(() =>
      requireOwnTenantOrSystemAdmin(mk({ tenantId: 'tenant-B' }), 'tenant-A'),
    ).toThrow(ForbiddenError);
  });
  it('SystemAdmin bypasses tenant check', () => {
    expect(() =>
      requireOwnTenantOrSystemAdmin(
        mk({ userId: 'sysadmin-sub', tenantId: 'tenant-B' }),
        'tenant-A',
      ),
    ).not.toThrow();
  });
});

describe('requireSystemAdmin', () => {
  it('blocks non-SystemAdmin', () => {
    expect(() => requireSystemAdmin(mk())).toThrow(ForbiddenError);
  });
  it('allows SystemAdmin', () => {
    expect(() =>
      requireSystemAdmin(mk({ userId: 'sysadmin-sub' })),
    ).not.toThrow();
  });
});
