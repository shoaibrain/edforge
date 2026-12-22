import {
  JwtStrategy,
  claimCheckMode,
  tenantClaimMismatch,
  AUTH_METRIC_NAMESPACE,
  AUTH_CLAIM_MISMATCH_METRIC,
} from './jwt.strategy';
import { AuthConfig } from './auth-config';
import { TrustedPools, issuerOf } from './trusted-pools';
import { unverifiedIssuer } from './jwt.strategy';
import { UnauthorizedException } from '@nestjs/common';

/**
 * R1.7 / AUD.6 — the validated-payload → TenantContext mapping. passport-jwt
 * rejects expired/malformed/wrong-audience tokens BEFORE `validate()` runs (via
 * the strategy options: RS256, issuer, audience, JWKS, default ignoreExpiration
 * = false), so those 401 paths are passport's contract. `validate()` is our
 * code: it must populate the request context and normalize tier/role — an
 * unknown role must fall back to least privilege, not fail open.
 */
const authConfig = {
  authority: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_TESTPOOL',
  clientId: 'test-client-id',
  userPoolId: 'us-east-1_TESTPOOL',
  region: 'us-east-1',
} as unknown as AuthConfig;

const basePayload = {
  sub: 'user-uuid',
  'cognito:username': 'johndoe-tenant',
  'cognito:groups': ['tenant-uuid'],
  'custom:tenantId': 'tenant-uuid',
  'custom:tenantTier': 'BASIC',
  'custom:tenantName': 'Acme School',
  'custom:userRole': 'TenantAdmin',
  email: 'john@acme.edu',
  iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_TESTPOOL',
  aud: 'test-client-id',
  iat: 1,
  exp: 2,
  jti: 'jti-1',
} as any;

describe('JwtStrategy.validate', () => {
  const strategy = new JwtStrategy(authConfig);

  it('populates TenantContext from Cognito claims', async () => {
    const ctx = await strategy.validate(basePayload);
    expect(ctx).toMatchObject({
      userId: 'user-uuid',
      username: 'johndoe-tenant',
      tenantId: 'tenant-uuid',
      tenantName: 'Acme School',
      email: 'john@acme.edu',
      globalRole: 'TenantAdmin',
      tenantTier: 'BASIC',
      appClientId: 'test-client-id',
    });
  });

  it.each([
    ['BASIC', 'BASIC'],
    ['basic', 'BASIC'],
    ['ADVANCED', 'BASIC'],
    ['premium', 'BASIC'],
    ['garbage', 'BASIC'],
    [undefined, 'BASIC'],
  ])('normalizes tenantTier %s → %s', async (input, expected) => {
    const ctx = await strategy.validate({ ...basePayload, 'custom:tenantTier': input });
    expect(ctx.tenantTier).toBe(expected);
  });

  it.each([
    ['TenantAdmin', 'TenantAdmin'],
    ['TenantUser', 'TenantUser'],
    ['StandardUser', 'TenantUser'],
    ['SuperAdmin', 'TenantUser'],
    [undefined, 'TenantUser'],
  ])('normalizes globalRole %s → %s (unknown falls back to least privilege)', async (input, expected) => {
    const ctx = await strategy.validate({ ...basePayload, 'custom:userRole': input });
    expect(ctx.globalRole).toBe(expected);
  });

  it.each([
    [true, true],
    ['true', true],
    [false, false],
    ['false', false],
    [undefined, false],
  ])('maps email_verified %s → emailVerified %s', async (input, expected) => {
    const ctx = await strategy.validate({ ...basePayload, email_verified: input });
    expect(ctx.emailVerified).toBe(expected);
  });
});

/**
 * LILI-BUG #506 G3 — this line ran on every authenticated request to every
 * service and wrote the operator's email address into CloudWatch. On a platform
 * holding minors' records that is a compliance defect, so the identifier is the
 * opaque Cognito sub. The line itself stays: it is the one log line that proves
 * a route is instrumented at all (#506 G4).
 */
describe('JwtStrategy.validate — the audit line carries no PII (#506 G3)', () => {
  it('logs the Cognito sub, never the email address', async () => {
    const strategy = new JwtStrategy(authConfig);
    const debug = jest.spyOn((strategy as any).logger, 'debug').mockImplementation(() => undefined);

    await strategy.validate(basePayload);

    expect(debug).toHaveBeenCalledTimes(1);
    const emitted = String(debug.mock.calls[0][0]);
    expect(emitted).toContain(basePayload.sub);
    expect(emitted).toContain(basePayload['custom:tenantId']);
    expect(emitted).not.toContain('@');
    expect(emitted).not.toContain(basePayload.email);
  });
});

describe('JwtStrategy.validate — tenant-claim check (FIN-1.6)', () => {
  const strategy = new JwtStrategy(authConfig);
  const original = JwtStrategy.writeMetricLine;
  let lines: string[];

  beforeEach(() => {
    lines = [];
    JwtStrategy.writeMetricLine = (line) => lines.push(line);
  });
  afterEach(() => {
    JwtStrategy.writeMetricLine = original;
    delete process.env.AUTH_CLAIM_CHECK;
  });

  it('claimCheckMode defaults to off; "warn" and "enforce" turn it on', () => {
    expect(claimCheckMode(undefined)).toBe('off');
    expect(claimCheckMode('')).toBe('off');
    expect(claimCheckMode('garbage')).toBe('off');
    expect(claimCheckMode(' WARN ')).toBe('warn');
    expect(claimCheckMode('Enforce')).toBe('enforce');
  });

  it.each([
    [{ 'cognito:groups': ['tenant-uuid'], 'custom:tenantId': 'tenant-uuid' }, null],
    [{ 'cognito:groups': ['other', 'tenant-uuid'], 'custom:tenantId': 'tenant-uuid' }, null],
    [{ 'cognito:groups': ['other-tenant'], 'custom:tenantId': 'tenant-uuid' }, 'tenant-not-in-groups'],
    [{ 'cognito:groups': [], 'custom:tenantId': 'tenant-uuid' }, 'no-groups'],
    [{ 'custom:tenantId': 'tenant-uuid' }, 'no-groups'],
  ])('tenantClaimMismatch(%j) → %s', (payload, expected) => {
    expect(tenantClaimMismatch(payload as any)).toBe(expected);
  });

  it('off (default): a mismatched token passes and nothing is counted', async () => {
    const ctx = await strategy.validate({ ...basePayload, 'cognito:groups': ['other-tenant'] });
    expect(ctx.tenantId).toBe('tenant-uuid');
    expect(lines).toEqual([]);
  });

  it('warn: a consistent token passes silently', async () => {
    process.env.AUTH_CLAIM_CHECK = 'warn';
    await strategy.validate(basePayload);
    expect(lines).toEqual([]);
  });

  it.each([
    [{ 'cognito:groups': ['other-tenant'] }, 'tenant-not-in-groups'],
    [{ 'cognito:groups': undefined }, 'no-groups'],
  ])('warn: %j passes and writes one AuthClaimMismatch line (%s)', async (override, reason) => {
    process.env.AUTH_CLAIM_CHECK = 'warn';
    const ctx = await strategy.validate({ ...basePayload, ...override });
    expect(ctx.userId).toBe('user-uuid');
    expect(lines).toHaveLength(1);
    const emf = JSON.parse(lines[0]);
    expect(emf._aws.CloudWatchMetrics[0]).toMatchObject({
      Namespace: AUTH_METRIC_NAMESPACE,
      Dimensions: [['Reason']],
      Metrics: [{ Name: AUTH_CLAIM_MISMATCH_METRIC, Unit: 'Count' }],
    });
    expect(emf).toMatchObject({ Reason: reason, Mode: 'warn', [AUTH_CLAIM_MISMATCH_METRIC]: 1 });
    expect(lines[0]).not.toContain('john@acme.edu');
  });

  it('warn: a failing metric writer does not fail authentication', async () => {
    process.env.AUTH_CLAIM_CHECK = 'warn';
    JwtStrategy.writeMetricLine = () => {
      throw new Error('stdout closed');
    };
    await expect(strategy.validate({ ...basePayload, 'cognito:groups': [] })).resolves.toMatchObject({ userId: 'user-uuid' });
  });
});

describe('JwtStrategy.validate — tenant-claim check, enforce (FIN-1.8)', () => {
  const strategy = new JwtStrategy(authConfig);
  const original = JwtStrategy.writeMetricLine;
  let lines: string[];

  beforeEach(() => {
    lines = [];
    JwtStrategy.writeMetricLine = (line) => lines.push(line);
    process.env.AUTH_CLAIM_CHECK = 'enforce';
  });
  afterEach(() => {
    JwtStrategy.writeMetricLine = original;
    delete process.env.AUTH_CLAIM_CHECK;
  });

  it('a normal login (tenant in its groups) works', async () => {
    await expect(strategy.validate(basePayload)).resolves.toMatchObject({ tenantId: 'tenant-uuid' });
    expect(lines).toEqual([]);
  });

  it.each([[['other-tenant']], [[]], [undefined]])('groups %j → 401, counted with Mode enforce', async (groups) => {
    await expect(strategy.validate({ ...basePayload, 'cognito:groups': groups })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ Mode: 'enforce', [AUTH_CLAIM_MISMATCH_METRIC]: 1 });
  });
});

describe('JwtStrategy — #1785 tokens from a tenant\'s own pool', () => {
  const TENANT_ISS = issuerOf('us-east-1', 'us-east-1_TENANTPOOL');
  const original = JwtStrategy.trustedPoolsFor;
  let strategy: JwtStrategy;
  beforeAll(() => {
    JwtStrategy.trustedPoolsFor = (cfg) =>
      new TrustedPools({ issuer: cfg.authority, appClientId: cfg.clientId }, 'us-east-1', {
        send: async () => ({ Parameters: [{ Value: JSON.stringify({ userPoolId: 'us-east-1_TENANTPOOL', appClientId: 'tenant-client', tenantId: 'tenant-uuid' }) }] }),
      });
    strategy = new JwtStrategy(authConfig);
  });
  afterAll(() => (JwtStrategy.trustedPoolsFor = original));

  it('accepts a token of its own tenant from its own pool and client', async () => {
    const ctx = await strategy.validate({ ...basePayload, iss: TENANT_ISS, aud: 'tenant-client' });
    expect(ctx).toMatchObject({ tenantId: 'tenant-uuid', userPoolId: 'us-east-1_TENANTPOOL', appClientId: 'tenant-client' });
  });

  it('does not need the tenant group in its own pool (a migrated user has none), even with the claim check enforced', async () => {
    process.env.AUTH_CLAIM_CHECK = 'enforce';
    try {
      const ctx = await strategy.validate({ ...basePayload, iss: TENANT_ISS, aud: 'tenant-client', 'cognito:groups': undefined });
      expect(ctx.tenantId).toBe('tenant-uuid');
    } finally {
      delete process.env.AUTH_CLAIM_CHECK;
    }
  });

  it('refuses another tenant\'s claim from that pool', async () => {
    await expect(strategy.validate({ ...basePayload, iss: TENANT_ISS, aud: 'tenant-client', 'custom:tenantId': 'other', 'cognito:groups': ['other'] })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('refuses the wrong app client and an untrusted issuer', async () => {
    await expect(strategy.validate({ ...basePayload, iss: TENANT_ISS, aud: 'test-client-id' })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(strategy.validate({ ...basePayload, aud: 'tenant-client' })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(strategy.validate({ ...basePayload, iss: issuerOf('us-east-1', 'us-east-1_EVIL') })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('refuses a token claiming that tenant from the shared pool, and still accepts other tenants there', async () => {
    await expect(strategy.validate(basePayload)).rejects.toThrow('signs in through its own user pool');
    const other = await strategy.validate({ ...basePayload, 'custom:tenantId': 'other', 'cognito:groups': ['other'] });
    expect(other).toMatchObject({ tenantId: 'other' });
  });

  it('reads the issuer of an unverified token, and nothing from garbage', () => {
    const body = Buffer.from(JSON.stringify({ iss: TENANT_ISS })).toString('base64url');
    expect(unverifiedIssuer(`h.${body}.s`)).toBe(TENANT_ISS);
    expect(unverifiedIssuer('garbage')).toBeUndefined();
    expect(unverifiedIssuer('a.!!!.c')).toBeUndefined();
  });
});
