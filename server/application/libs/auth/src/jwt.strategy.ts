/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: MIT-0
 */
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PassportStrategy } from '@nestjs/passport';
import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { passportJwtSecret } from 'jwks-rsa';
import { AuthConfig } from './auth-config';
import { TenantContext, TenantTier, GlobalRole } from './tenant-context.interface';
import { stableUserId } from './stable-user-id';
import { TrustedPools, type TrustedPool } from './trusted-pools';

type KeyCallback = (err: unknown, key?: string | Buffer) => void;
type KeyProvider = (request: unknown, rawJwtToken: string, done: KeyCallback) => void;

/** The `iss` of a token before its signature is checked; only used to choose which pool's keys verify it. */
export function unverifiedIssuer(rawJwtToken: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(rawJwtToken.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return typeof payload?.iss === 'string' ? payload.iss : undefined;
  } catch {
    return undefined;
  }
}

/**
 * JWT Cognito Payload Interface
 * Maps Cognito JWT claims to typed properties
 */
interface CognitoJwtPayload {
  sub: string;
  'cognito:username': string;
  'cognito:groups'?: string[];
  'custom:tenantId': string;
  'custom:tenantTier': string;
  'custom:tenantName': string;
  'custom:userRole'?: string;
  'custom:edforgeUserId'?: string;
  email: string;
  email_verified?: boolean | string;
  phone_number?: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
}

/**
 * S-01 defence in depth (FIN-1.6, FIN-1.8): a token's `custom:tenantId` should
 * be one of its `cognito:groups` (the tenant group a user is added to at
 * creation). `AUTH_CLAIM_CHECK` decides what a mismatch does:
 *   - `off` (default): nothing.
 *   - `warn`: log it and count it (metric `AuthClaimMismatch`); the request proceeds.
 *   - `enforce`: log and count it, then refuse the request (401).
 * There is no admin group, so the role claim is not checked here.
 */
export type ClaimCheckMode = 'off' | 'warn' | 'enforce';

export function claimCheckMode(raw: string | undefined = process.env.AUTH_CLAIM_CHECK): ClaimCheckMode {
  const mode = raw?.trim().toLowerCase();
  return mode === 'warn' || mode === 'enforce' ? mode : 'off';
}

export type ClaimMismatch = 'no-groups' | 'tenant-not-in-groups';

export function tenantClaimMismatch(payload: {
  'cognito:groups'?: unknown;
  'custom:tenantId'?: string;
}): ClaimMismatch | null {
  const groups = Array.isArray(payload['cognito:groups']) ? payload['cognito:groups'] : [];
  if (groups.length === 0) return 'no-groups';
  return groups.includes(payload['custom:tenantId']) ? null : 'tenant-not-in-groups';
}

export const AUTH_METRIC_NAMESPACE = 'EdForge/Auth';
export const AUTH_CLAIM_MISMATCH_METRIC = 'AuthClaimMismatch';

/** One CloudWatch Embedded Metric Format line: no IAM needed, the log stream carries it. */
export function claimMismatchEmf(reason: ClaimMismatch, mode: ClaimCheckMode, at: number): string {
  return JSON.stringify({
    _aws: {
      Timestamp: at,
      CloudWatchMetrics: [
        { Namespace: AUTH_METRIC_NAMESPACE, Dimensions: [['Reason']], Metrics: [{ Name: AUTH_CLAIM_MISMATCH_METRIC, Unit: 'Count' }] },
      ],
    },
    Reason: reason,
    Mode: mode,
    [AUTH_CLAIM_MISMATCH_METRIC]: 1,
  });
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  /** Where the metric line goes; replaced in tests. */
  static writeMetricLine: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  };

  private readonly logger = new Logger(JwtStrategy.name);

  /** Builds the trusted pool set; replaced in tests. */
  static trustedPoolsFor: (authConfig: AuthConfig) => TrustedPools = (authConfig) =>
    new TrustedPools({ issuer: authConfig.authority, appClientId: authConfig.clientId }, authConfig.region);

  private readonly pools: TrustedPools;

  constructor(private readonly authConfig: AuthConfig) {
    const pools = JwtStrategy.trustedPoolsFor(authConfig);
    const keyProviders = new Map<string, KeyProvider>();
    const keyFor: KeyProvider = (request, rawJwtToken, done) => {
      pools
        .resolve(unverifiedIssuer(rawJwtToken))
        .then((pool) => {
          if (!pool) return done(new UnauthorizedException('Token issuer is not a trusted user pool'));
          let provider = keyProviders.get(pool.issuer);
          if (!provider) {
            provider = passportJwtSecret({ cache: true, rateLimit: true, jwksRequestsPerMinute: 5, jwksUri: `${pool.issuer}/.well-known/jwks.json` }) as KeyProvider;
            keyProviders.set(pool.issuer, provider);
          }
          provider(request, rawJwtToken, done);
        })
        .catch((err) => done(err));
    };

    // The pool's issuer and app client are checked in validate(): one strategy serves every trusted pool.
    super({
      secretOrKeyProvider: keyFor,
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      algorithms: ['RS256']
    });
    this.pools = pools;

    this.logger.log(`JWT Strategy initialized with authority: ${authConfig.authority}`);
  }

  /**
   * Validate and transform JWT payload into TenantContext
   * 
   * @param payload - Raw Cognito JWT payload
   * @returns Type-safe TenantContext
   */
  async validate(payload: CognitoJwtPayload): Promise<TenantContext> {
    const pool = await this.pools.resolve(payload.iss);
    this.assertIssuedFor(pool, payload);
    const ownPool = await this.pools.ownPoolIssuerOf(payload['custom:tenantId']);
    if (ownPool && ownPool !== payload.iss) {
      this.logger.warn(`Token for a tenant with its own pool came from another pool, user ${payload.sub}`);
      throw new UnauthorizedException('Token tenant signs in through its own user pool');
    }

    // Extract User Pool ID from issuer URL
    // Format: https://cognito-idp.{region}.amazonaws.com/{userPoolId}
    const match = payload.iss.match(/([a-z\d_-]+)(\/*|)$/gi);
    const userPoolId = match?.[0] || '';

    // Validate and normalize tenant tier
    const tenantTier = this.normalizeTenantTier(payload['custom:tenantTier']);
    
    // Validate and normalize global role
    const globalRole = this.normalizeGlobalRole(payload['custom:userRole']);

    // A tenant pool's tokens are already pinned to its tenant; a migrated user has no tenant group there yet.
    const mode = pool?.tenantId ? 'off' : claimCheckMode();
    if (mode !== 'off') {
      const mismatch = tenantClaimMismatch(payload);
      if (mismatch) {
        this.logger.warn(`Tenant claim check (${mode}): ${mismatch} for user ${payload.sub}`);
        try {
          JwtStrategy.writeMetricLine(claimMismatchEmf(mismatch, mode, Date.now()));
        } catch {
          // A metric write must never fail authentication.
        }
        if (mode === 'enforce') {
          throw new UnauthorizedException('Token tenant does not match its groups');
        }
      }
    }

    const context: TenantContext = {
      userId: stableUserId(payload) ?? payload.sub,
      username: payload['cognito:username'],
      tenantId: payload['custom:tenantId'],
      tenantTier,
      tenantName: payload['custom:tenantName'],
      email: payload.email,
      emailVerified: payload.email_verified === true || payload.email_verified === 'true',
      globalRole,
      userPoolId,
      appClientId: payload.aud,
    };

    this.logger.debug(`JWT validated for user ${context.userId} in tenant ${context.tenantId}`);
    
    return context;
  }

  /** The token must come from a trusted pool, for that pool's app client, and (for a tenant's own pool) for that tenant. */
  private assertIssuedFor(pool: TrustedPool | undefined, payload: CognitoJwtPayload): void {
    if (!pool) throw new UnauthorizedException('Token issuer is not a trusted user pool');
    if (payload.aud !== pool.appClientId) throw new UnauthorizedException('Token is not for this app client');
    if (pool.tenantId !== undefined && payload['custom:tenantId'] !== pool.tenantId) {
      this.logger.warn(`Token tenant does not match its pool for user ${payload.sub}`);
      throw new UnauthorizedException('Token tenant does not match its user pool');
    }
  }

  /**
   * Normalize tenant tier to valid enum value
   */
  private normalizeTenantTier(tier: string | undefined): TenantTier {
    if (tier?.toUpperCase() !== 'BASIC') {
      this.logger.warn(`Unknown tenant tier "${tier}", defaulting to BASIC`);
    }
    return 'BASIC';
  }

  /**
   * Normalize global role to valid enum value
   */
  private normalizeGlobalRole(role: string | undefined): GlobalRole {
    if (role === 'TenantAdmin') return role;
    if (role === 'TenantUser') return role;
    if (role === 'StandardUser') {
      this.logger.warn('Legacy role "StandardUser" mapped to "TenantUser"');
      return 'TenantUser';
    }
    this.logger.warn(`Unknown global role "${role}", defaulting to TenantUser`);
    return 'TenantUser';
  }
}
