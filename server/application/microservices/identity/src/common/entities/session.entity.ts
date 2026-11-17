/**
 * Session Entity for Identity Service
 * 
 * Key Structure:
 * - PK: TENANT#{tenantId}
 * - SK: SESSION#{sessionId}
 * 
 * GSI2 (Token Lookup):
 * - GSI2PK: TOKEN#{accessTokenHash}
 * - GSI2SK: {expiresAt} (for TTL sorting)
 * 
 * TTL: Sessions auto-expire after 24 hours
 */

import { v5 as uuidv5 } from 'uuid';
import { 
  BaseEntity, 
  SessionStatus,
  EntityKeyBuilder 
} from './base.entity';

/**
 * Session entity stored in DynamoDB
 */
export interface Session extends BaseEntity {
  entityType: 'SESSION';
  
  // Session identity
  sessionId: string;
  userId: string;
  
  // Tokens (hashed for security)
  accessTokenHash: string;
  refreshTokenHash: string;
  
  // Expiration
  accessTokenExpiresAt: string;
  refreshTokenExpiresAt: string;
  
  // Session metadata
  status: SessionStatus;
  deviceInfo?: DeviceInfo;
  ipAddress?: string;
  userAgent?: string;
  /** CORE-8.B08 — Cognito's origin_jti: one row per authentication, kept across its token refreshes. */
  originJti?: string;
  
  // DynamoDB TTL (Unix timestamp in seconds)
  ttl: number;
  
  // GSI Keys
  gsi2pk: string;  // TOKEN#{accessTokenHash}
  gsi2sk: string;  // {expiresAt} for sorting
}

/**
 * Device information for session tracking
 */
export interface DeviceInfo {
  deviceType: 'desktop' | 'mobile' | 'tablet' | 'unknown';
  os?: string;
  browser?: string;
  deviceId?: string;
}

/**
 * Create a new Session entity with proper keys
 */
export function createSessionEntity(
  tenantId: string,
  sessionId: string,
  userId: string,
  accessTokenHash: string,
  refreshTokenHash: string,
  accessTokenExpiresAt: Date,
  refreshTokenExpiresAt: Date,
  createdBy: string,
  metadata?: {
    deviceInfo?: DeviceInfo;
    ipAddress?: string;
    userAgent?: string;
    originJti?: string;
  }
): Session {
  const now = new Date().toISOString();
  const accessExpiry = accessTokenExpiresAt.toISOString();
  const refreshExpiry = refreshTokenExpiresAt.toISOString();
  
  // TTL is the refresh token expiry in Unix seconds
  const ttl = Math.floor(refreshTokenExpiresAt.getTime() / 1000);
  
  return {
    tenantId,
    entityKey: EntityKeyBuilder.session(sessionId),
    entityType: 'SESSION',
    sessionId,
    userId,
    accessTokenHash,
    refreshTokenHash,
    accessTokenExpiresAt: accessExpiry,
    refreshTokenExpiresAt: refreshExpiry,
    status: 'active',
    deviceInfo: metadata?.deviceInfo,
    ipAddress: metadata?.ipAddress,
    userAgent: metadata?.userAgent,
    ...(metadata?.originJti && { originJti: metadata.originJti }),
    ttl,
    gsi2pk: `TOKEN#${accessTokenHash}`,
    gsi2sk: accessExpiry,
    createdAt: now,
    createdBy,
    updatedAt: now,
    updatedBy: createdBy,
    version: 1,
  };
}

const SESSION_ORIGIN_NAMESPACE = '6f1c2b5e-8d4a-4f3e-9b7a-2c1d0e9f8a7b';

/**
 * CORE-8.B08 (LC-15) — the session id of one authentication: derived from
 * the user and Cognito's origin_jti, so a reload or a token refresh finds
 * the same row instead of creating one.
 */
export function sessionIdForOrigin(userId: string, originJti: string): string {
  return uuidv5(`${userId}:${originJti}`, SESSION_ORIGIN_NAMESPACE);
}

/**
 * Session token expiry configuration
 */
export const SESSION_CONFIG = {
  // Access token expires in 1 hour
  ACCESS_TOKEN_EXPIRY_SECONDS: 60 * 60,
  
  // Refresh token expires in 24 hours
  REFRESH_TOKEN_EXPIRY_SECONDS: 60 * 60 * 24,
  
  // Maximum sessions per user
  MAX_SESSIONS_PER_USER: 5,
};

