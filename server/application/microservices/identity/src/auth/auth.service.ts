/**
 * Auth Service - Handles authentication flows
 * 
 * Integrates Cognito for authentication with DynamoDB for session management.
 */

import { 
  Injectable, 
  Logger, 
  UnauthorizedException,
  NotFoundException,
} from '@nestjs/common';
import {
  CognitoIdentityProviderClient,
  AdminInitiateAuthCommand,
  AdminRespondToAuthChallengeCommand,
  AdminUserGlobalSignOutCommand,
  AuthFlowType,
  ChallengeNameType,
  AdminGetUserCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import * as crypto from 'crypto';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityAnalyticsEventsService } from '../common/services/identity-analytics-events.service';
import { 
  Session, 
} from '../common/entities/session.entity';
import { User, UserPreferences, createDefaultPreferences } from '../common/entities/user.entity';
import { normaliseEmail, recordCoreMetric } from '@app/common-utils';
import { STABLE_USER_ID_CLAIM } from '@app/auth';
import { syncAccountEmail } from '../users/email-change';
import { RoleAssignment, EntityKeyBuilder, GSIKeyBuilder, RequestContext } from '../common/entities';
import type {
  RefreshTokenDto,
  RefreshTokenResponseDto,
  LogoutDto,
  CurrentUserResponseDto,
  AuthSchoolRoleDto,
} from '@aibrains/shared-types';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly cognitoClient: CognitoIdentityProviderClient;
  private readonly userPoolId: string;
  private readonly clientId: string;

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly analytics: IdentityAnalyticsEventsService,
  ) {
    this.cognitoClient = new CognitoIdentityProviderClient({
      region: process.env.AWS_REGION || 'us-east-1',
    });
    this.userPoolId = process.env.COGNITO_USER_POOL_ID || '';
    this.clientId = process.env.COGNITO_CLIENT_ID || '';
  }

  /**
   * Refresh access token
   */
  async refreshToken(
    refreshTokenDto: RefreshTokenDto,
    tenantId: string,
    userId: string
  ): Promise<RefreshTokenResponseDto> {
    try {
      // Verify refresh token exists in our session store
      const client = this.dynamoDBClient.getSystemClient();
      const refreshTokenHash = this.hashToken(refreshTokenDto.refreshToken);

      // Get session by user
      const sessionsResult = await this.dynamoDBClient.query<Session>(
        client,
        tenantId,
        `SESSION#`,
        'userId = :userId AND refreshTokenHash = :refreshTokenHash AND #status = :status',
        {
          ':userId': userId,
          ':refreshTokenHash': refreshTokenHash,
          ':status': 'active',
        },
        { '#status': 'status' }
      );

      if (sessionsResult.items.length === 0) {
        throw new UnauthorizedException('Invalid refresh token');
      }

      // Refresh with Cognito
      const authResult = await this.cognitoClient.send(new AdminInitiateAuthCommand({
        UserPoolId: this.userPoolId,
        ClientId: this.clientId,
        AuthFlow: AuthFlowType.REFRESH_TOKEN_AUTH,
        AuthParameters: {
          REFRESH_TOKEN: refreshTokenDto.refreshToken,
        },
      }));

      if (!authResult.AuthenticationResult?.AccessToken) {
        throw new UnauthorizedException('Token refresh failed');
      }

      const { AccessToken, ExpiresIn } = authResult.AuthenticationResult;

      // Update session with new access token hash
      const session = sessionsResult.items[0];
      const newAccessTokenHash = this.hashToken(AccessToken);
      const newAccessTokenExpiry = new Date(Date.now() + (ExpiresIn || 3600) * 1000);

      await this.dynamoDBClient.updateItem(
        client,
        tenantId,
        session.entityKey,
        'SET accessTokenHash = :accessTokenHash, accessTokenExpiresAt = :expiresAt, gsi2pk = :gsi2pk, updatedAt = :updatedAt',
        {
          ':accessTokenHash': newAccessTokenHash,
          ':expiresAt': newAccessTokenExpiry.toISOString(),
          ':gsi2pk': `TOKEN#${newAccessTokenHash}`,
          ':updatedAt': new Date().toISOString(),
        }
      );

      // Layer 4.4 — SessionRefreshed (non-blocking).
      this.analytics.emitSessionRefreshed({
        tenantId,
        userId,
        metadata: { sessionId: session.sessionId },
      });

      return {
        accessToken: AccessToken,
        expiresIn: ExpiresIn || 3600,
        tokenType: 'Bearer',
      };
    } catch (error: any) {
      if (error instanceof UnauthorizedException) {
        throw error;
      }
      this.logger.error(`Token refresh failed: ${error.message}`, error.stack);
      throw new UnauthorizedException('Token refresh failed');
    }
  }

  /**
   * Logout - invalidate session(s)
   */
  async logout(
    logoutDto: LogoutDto,
    context: RequestContext
  ): Promise<void> {
    const client = this.dynamoDBClient.getSystemClient();

    if (logoutDto.allSessions) {
      // Revoke all sessions for user
      const sessionsResult = await this.dynamoDBClient.query<Session>(
        client,
        context.tenantId,
        `SESSION#`,
        'userId = :userId AND #status = :status',
        { ':userId': context.userId, ':status': 'active' },
        { '#status': 'status' }
      );

      for (const session of sessionsResult.items) {
        await this.dynamoDBClient.updateItem(
          client,
          context.tenantId,
          session.entityKey,
          'SET #status = :status, updatedAt = :updatedAt',
          { ':status': 'revoked', ':updatedAt': new Date().toISOString() },
          undefined,
          { '#status': 'status' }
        );
      }

      this.logger.log(`All sessions revoked for user: ${context.userId}`);

      // Layer 4.4 — SessionRevoked (revokedAll=true) then Logout.
      this.analytics.emitSessionRevoked({
        tenantId: context.tenantId,
        userId: context.userId,
        rawRole: context.globalRole,
        metadata: {
          revokedAll: true,
          revokedCount: sessionsResult.items.length,
        },
      });
      this.analytics.emitLogout({
        tenantId: context.tenantId,
        userId: context.userId,
        rawRole: context.globalRole,
        metadata: { allSessions: true },
      });
    } else if (logoutDto.sessionId) {
      // Revoke specific session
      try {
        await this.dynamoDBClient.updateItem(
          client,
          context.tenantId,
          EntityKeyBuilder.session(logoutDto.sessionId),
          'SET #status = :status, updatedAt = :updatedAt',
          { ':status': 'revoked', ':updatedAt': new Date().toISOString(), ':userId': context.userId },
          'userId = :userId',
          { '#status': 'status' }
        );
      } catch (error: any) {
        if (error?.name !== 'ConditionalCheckFailedException') throw error;
        throw new NotFoundException('Session not found');
      }

      this.logger.log(`Session revoked: ${logoutDto.sessionId}`);

      // Layer 4.4 — SessionRevoked (single) + Logout.
      this.analytics.emitSessionRevoked({
        tenantId: context.tenantId,
        userId: context.userId,
        rawRole: context.globalRole,
        metadata: { sessionId: logoutDto.sessionId, revokedAll: false },
      });
      this.analytics.emitLogout({
        tenantId: context.tenantId,
        userId: context.userId,
        rawRole: context.globalRole,
        metadata: { sessionId: logoutDto.sessionId, allSessions: false },
      });
    }
  }

  /**
   * Get current user info
   * 
   * Cognito-First Pattern (sbt-aws aligned):
   * 1. Get user from Cognito (source of truth - always exists after provisioning)
   * 2. Optionally enrich with DynamoDB extensions (school roles, preferences)
   * 3. Never fail if DynamoDB record doesn't exist
   */
  async getCurrentUser(context: RequestContext): Promise<CurrentUserResponseDto> {
    // 1. ALWAYS get user from Cognito (source of truth)
    // This works for any user created via provisioning or Cognito Hosted UI
    // Try multiple username formats in order of preference:
    // 1. cognito:username (most reliable - matches Cognito's internal username)
    // 2. sub (user ID - Cognito's unique identifier)
    // 3. email (if email is used as username)
    let cognitoUser;
    let lastError: any;
    
    // First try: Use cognito:username (most reliable)
    if (context.username) {
      try {
        cognitoUser = await this.cognitoClient.send(new AdminGetUserCommand({
          UserPoolId: this.userPoolId,
          Username: context.username,
        }));
      } catch (error: any) {
        lastError = error;
        this.logger.debug(`Failed to get user by username for userId=${context.userId}, trying alternatives...`);
      }
    }
    
    // Second try: Use sub (user ID) if username didn't work
    if (!cognitoUser) {
      try {
        cognitoUser = await this.cognitoClient.send(new AdminGetUserCommand({
          UserPoolId: this.userPoolId,
          Username: context.userId,
        }));
      } catch (error: any) {
        lastError = error;
        this.logger.debug(`Failed to get user with userId=${context.userId}, trying email...`);
      }
    }
    
    // Third try: Use email (if email is used as username)
    if (!cognitoUser) {
      try {
        cognitoUser = await this.cognitoClient.send(new AdminGetUserCommand({
          UserPoolId: this.userPoolId,
          Username: context.email,
        }));
      } catch (error: any) {
        lastError = error;
        this.logger.error(`Failed to get user from Cognito for userId=${context.userId}: ${error.message}`);
        throw new UnauthorizedException('User not found in identity provider');
      }
    }

    const userAttributes = cognitoUser.UserAttributes?.reduce((acc, attr) => {
      acc[attr.Name || ''] = attr.Value || '';
      return acc;
    }, {} as Record<string, string>) || {};

    // Extract user info from Cognito (always available)
    const userId = userAttributes[STABLE_USER_ID_CLAIM] || userAttributes['sub'] || context.userId;
    // CORE-13.B08 (DATA-13) — the stored form is trimmed and lower-cased.
    const email = normaliseEmail(userAttributes['email'] || context.email) ?? '';
    const firstName = userAttributes['given_name'] || '';
    const lastName = userAttributes['family_name'] || '';
    const globalRole = userAttributes['custom:userRole'] || context.globalRole || 'TenantUser';
    const userStatus = cognitoUser.UserStatus || 'CONFIRMED';
    const enabled = cognitoUser.Enabled !== false;

    // 2. Self-healing: Create user in DynamoDB if not exists
    const client = this.dynamoDBClient.getSystemClient();
    let user = await this.dynamoDBClient.getItem<User>(
      client,
      context.tenantId,
      EntityKeyBuilder.user(userId)
    );

    // A login moved to a new email leaves `USER_ALIAS#{old sub}` behind; a
    // token of the old login must not grow a second USER row for the person.
    if (!user && await this.dynamoDBClient.getItem(client, context.tenantId, `USER_ALIAS#${userId}`)) {
      recordCoreMetric('SelfHealReplacedLoginRefused', { Service: 'identity' });
      this.logger.warn({ action: 'auth.self_heal_replaced_login_refused' });
      throw new UnauthorizedException('This login has been replaced; sign in with your current email');
    }

    if (!user) {
      // Self-healing: Create user from JWT claims (same pattern as login())
      this.logger.log(`Auto-creating user from JWT: ${userId}`);
      
      const now = new Date().toISOString();
      // Use cognitoUsername from context if available, otherwise fall back to email
      // This matches the pattern in login() which uses cognitoUser.Username
      const cognitoUsername = context.username || cognitoUser.Username || email;
      
      // Normalize globalRole to match login() behavior (line 135)
      // Only 'TenantAdmin' is preserved; all others default to 'TenantUser'
      const normalizedRole = globalRole === 'TenantAdmin' ? 'TenantAdmin' : 'TenantUser';
      
      user = {
        tenantId: context.tenantId,
        entityKey: EntityKeyBuilder.user(userId),
        entityType: 'USER',
        userId,
        email,
        cognitoUsername,
        cognitoSub: userId,
        firstName,
        lastName,
        globalRole: normalizedRole,
        // CORE-8.B01 (DATA-10) — a user Cognito has disabled is not made active.
        status: enabled ? 'active' : 'inactive',
        gsi1pk: GSIKeyBuilder.emailLookup(email),
        gsi1sk: `TENANT#${context.tenantId}`,
        createdAt: now,
        createdBy: userId,
        updatedAt: now,
        updatedBy: userId,
        version: 1,
      };
      await this.dynamoDBClient.putItem(client, user);

      // Create default preferences
      const defaultPreferences = createDefaultPreferences(context.tenantId, userId, userId);
      await this.dynamoDBClient.putItem(client, defaultPreferences);
      
      this.logger.log(`User auto-created in DynamoDB: ${userId} (tenant: ${context.tenantId})`);
    } else if (userAttributes['email_verified'] === 'true') {
      // CORE-13.B08 — a verified email changed in Cognito follows to the USER
      // and STAFF copies, and on to academics. Never fails /users/me.
      try {
        if ((await syncAccountEmail(this.dynamoDBClient, client, context, user, email)) === 'synced') {
          this.logger.log({ action: 'auth.account_email_synced', userId });
          user = { ...user, email };
        }
      } catch (err: unknown) {
        this.logger.warn({ action: 'auth.account_email_sync_failed', error: err instanceof Error ? err.name : String(err) });
        recordCoreMetric('AccountEmailSyncFailed', { Service: 'identity' });
      }
    }

    // 3. Get DynamoDB extensions
    let schoolRoles: AuthSchoolRoleDto[] = [];
    let preferences: UserPreferences | null = null;
    let currentSession: Session | null = null;

    try {
      // Get school role assignments (EdForge EMIS extension)
      const rolesResult = await this.dynamoDBClient.query<RoleAssignment>(
        client,
        context.tenantId,
        `USER#${userId}#ROLE#`,
        'isActive = :isActive',
        { ':isActive': true }
      );
      schoolRoles = rolesResult.items.map(role => ({
        schoolId: role.schoolId,
        role: role.role,
        departmentId: role.departmentId,
      }));
    } catch (error: any) {
      // No school roles - that's OK for fresh users
      this.logger.debug(`No school roles found for user ${userId}: ${error.message}`);
    }

    try {
      // Get user preferences (EdForge extension)
      preferences = await this.dynamoDBClient.getItem<UserPreferences>(
        client,
        context.tenantId,
        EntityKeyBuilder.userPreferences(userId)
      );
    } catch (error: any) {
      // No preferences - that's OK, will use defaults
      this.logger.debug(`No preferences found for user ${userId}: ${error.message}`);
    }

    try {
      // Get current session (optional tracking)
      const accessTokenHash = this.hashToken(context.jwtToken);
      const sessionResult = await this.dynamoDBClient.queryGSI<Session>(
        client,
        'GSI2',
        `TOKEN#${accessTokenHash}`,
        undefined,
        'eq',
        '#status = :status',
        { ':status': 'active' },
        { '#status': 'status' },
        1
      );
      currentSession = sessionResult.items[0] || null;
    } catch (error: any) {
      // No session tracking - that's OK for Hosted UI logins
      this.logger.debug(`No session found for user ${userId}: ${error.message}`);
    }

    // 3. Return combined response - NEVER fails if DynamoDB record missing
    this.logger.log(`User profile retrieved: ${userId} (Cognito: ${userStatus}, Roles: ${schoolRoles.length})`);

    return {
      user: {
        userId,
        email,
        firstName,
        lastName,
        globalRole: globalRole as any,
        tenantId: context.tenantId,
        roles: schoolRoles,
        preferences: preferences ? {
          theme: preferences.theme,
          language: preferences.language,
          timezone: preferences.timezone,
          defaultSchoolId: preferences.defaultSchoolId,
        } : undefined,
      },
      session: {
        sessionId: currentSession?.sessionId || '',
        createdAt: currentSession?.createdAt || new Date().toISOString(),
        expiresAt: currentSession?.accessTokenExpiresAt || '',
        deviceInfo: currentSession?.deviceInfo,
        ipAddress: currentSession?.ipAddress,
      },
    };
  }

  /**
   * Invalidate all sessions for a user.
   * 1. Revoke all active DynamoDB sessions
   * 2. Call Cognito AdminUserGlobalSignOut to invalidate refresh tokens
   *
   * Used when globalRole changes (promote/demote) or user is deactivated.
   * The JWT access token remains valid until expiry (1hr) — acceptable for MVP.
   */
  async invalidateAllUserSessions(
    tenantId: string,
    userId: string,
    cognitoUsername: string,
    reason: string
  ): Promise<{ revokedCount: number }> {
    const client = this.dynamoDBClient.getSystemClient();

    // A failed stamp still ends the sessions and signs out; it is rethrown after.
    let stampError: unknown;
    await this.dynamoDBClient.updateItem(
      client,
      tenantId,
      EntityKeyBuilder.user(userId),
      'SET accessEndedAt = :at',
      { ':at': Math.floor(Date.now() / 1000) },
      'attribute_exists(entityKey)',
    ).catch((error: { name?: string }) => {
      if (error.name !== 'ConditionalCheckFailedException') stampError = error;
    });

    // 1. Find and revoke all active DynamoDB sessions (every page, CORE-9.B01)
    const sessions: Session[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.dynamoDBClient.query<Session>(
        client,
        tenantId,
        'SESSION#',
        'userId = :userId AND #status = :status',
        { ':userId': userId, ':status': 'active' },
        { '#status': 'status' },
        500,
        cursor ? JSON.parse(Buffer.from(cursor, 'base64').toString()) : undefined,
      );
      sessions.push(...page.items);
      cursor = page.lastEvaluatedKey;
    } while (cursor);

    const now = new Date().toISOString();
    let revokedCount = 0;

    for (const session of sessions) {
      await this.dynamoDBClient.updateItem(
        client,
        tenantId,
        session.entityKey,
        'SET #status = :newStatus, updatedAt = :updatedAt, revokedReason = :reason',
        {
          ':newStatus': 'revoked',
          ':updatedAt': now,
          ':reason': reason,
        },
        undefined,
        { '#status': 'status' }
      );
      revokedCount++;
    }

    // 2. Cognito global sign-out (invalidates all refresh tokens)
    try {
      await this.cognitoClient.send(new AdminUserGlobalSignOutCommand({
        UserPoolId: this.userPoolId,
        Username: cognitoUsername,
      }));
      this.logger.log(`Cognito global sign-out for user ${userId} (${reason})`);
    } catch (error: any) {
      // Log but don't fail — DynamoDB sessions are already revoked
      this.logger.error(`Cognito global sign-out failed for ${userId}: ${error.message}`);
    }

    this.logger.log(`Revoked ${revokedCount} session(s) for user ${userId}: ${reason}`);
    if (stampError) throw stampError;
    return { revokedCount };
  }

  /**
   * Hash a token for storage
   */
  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }
}

