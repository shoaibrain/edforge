/**
 * Gateway Config Entity
 *
 * Stores payment gateway configuration per school.
 * One config per gateway per school.
 *
 * PK: tenantId
 * SK: GATEWAY_CONFIG#{schoolId}#{gateway}
 * GSI1PK: TENANT#{tid}#SCHOOL#{schoolId}
 * GSI1SK: GATEWAY_CONFIG#{displayOrder}#{gateway}
 *
 * The row never holds secret values (#1943): they live in SSM SecureString
 * `credentialsRef`; the row keeps only the field names, for masked display.
 */

import { v4 as uuid } from 'uuid';
import { BaseEntity, EntityKeyBuilder, GSIKeyBuilder } from './base.entity';
import type { PaymentGateway } from '@aibrains/shared-types';

export interface GatewayConfigEntity extends BaseEntity {
  entityType: 'GATEWAY_CONFIG';
  configId: string;
  schoolId: string;
  gateway: PaymentGateway;
  isEnabled: boolean;
  isTestMode: boolean;
  displayName: string;
  displayOrder: number;
  /** Names of the stored credential fields (never their values). */
  credentialKeys: string[];
  /** SSM parameter holding the credential values. */
  credentialsRef?: string;
  /** Pre-#1943 plaintext map; only the migration script reads it. */
  credentials?: Record<string, unknown>;

  // GSI keys
  gsi1pk: string;
  gsi1sk: string;
}

export function createGatewayConfigEntity(
  tenantId: string,
  schoolId: string,
  gateway: PaymentGateway,
  data: {
    isEnabled: boolean;
    isTestMode: boolean;
    displayName?: string;
    displayOrder?: number;
    credentialKeys: string[];
    credentialsRef: string;
  },
  userId: string,
): GatewayConfigEntity {
  const configId = uuid();
  const now = new Date().toISOString();

  const displayName = data.displayName || gateway.charAt(0).toUpperCase() + gateway.slice(1);

  return {
    tenantId,
    entityKey: EntityKeyBuilder.gatewayConfig(schoolId, gateway),
    entityType: 'GATEWAY_CONFIG',
    configId,
    schoolId,
    gateway,
    isEnabled: data.isEnabled,
    isTestMode: data.isTestMode,
    displayName,
    displayOrder: data.displayOrder ?? 0,
    credentialKeys: data.credentialKeys,
    credentialsRef: data.credentialsRef,

    gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId),
    gsi1sk: GSIKeyBuilder.entitySort('GATEWAY_CONFIG', `${String(data.displayOrder ?? 0).padStart(3, '0')}#${gateway}`),

    createdAt: now,
    createdBy: userId,
    updatedAt: now,
    updatedBy: userId,
    version: 1,
  };
}

/** A config with its credential values loaded from SSM; in memory only, never persisted or returned. */
export type ResolvedGatewayConfig = Omit<GatewayConfigEntity, 'credentials'> & {
  credentials: Record<string, string>;
};
