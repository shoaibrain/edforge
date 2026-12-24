/**
 * #2357 — a request for the principal to lower what a family owes or reverse
 * a payment (credit note, invoice void, payment void after the day's close,
 * payment plan). Nothing it names changes until it is approved.
 *
 * PK: tenantId
 * SK: MONEY_REQUEST#${schoolId}#${requestId}
 * GSI1PK: TENANT#{tid}#SCHOOL#{schoolId}
 * GSI1SK: MONEY_REQUEST#${status}#${requestedAt}   (existing GSI1, no new index)
 */

import type { MoneyRequestKind, MoneyRequestStatus } from '@aibrains/shared-types';
import { BaseEntity, GSIKeyBuilder } from './base.entity';

export interface MoneyRequestEntity extends BaseEntity {
  entityType: 'MONEY_REQUEST';
  requestId: string;
  schoolId: string;
  kind: MoneyRequestKind;
  status: MoneyRequestStatus;
  reason: string;
  amount: number;
  currency: string;
  studentIds: string[];
  targetId?: string;
  details?: Record<string, unknown>;
  /** Hash of the asked body, to tell a retry from a different request sent with the same key. */
  bodyHash: string;
  requestedBy: string;
  requestedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  approvalNotes?: string;
  declineReason?: string;
  resultId?: string;
  gsi1pk: string;
  gsi1sk: string;
}

export const moneyRequestKey = (schoolId: string, requestId: string): string => `MONEY_REQUEST#${schoolId}#${requestId}`;
export const moneyRequestGsi1sk = (status: MoneyRequestStatus, requestedAt: string): string => `MONEY_REQUEST#${status}#${requestedAt}`;

export function createMoneyRequestEntity(
  tenantId: string,
  schoolId: string,
  requestId: string,
  data: Pick<MoneyRequestEntity, 'kind' | 'reason' | 'amount' | 'currency' | 'studentIds' | 'targetId' | 'details' | 'bodyHash'>,
  userId: string,
): MoneyRequestEntity {
  const now = new Date().toISOString();
  const defined = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) as typeof data;
  return {
    tenantId,
    entityKey: moneyRequestKey(schoolId, requestId),
    entityType: 'MONEY_REQUEST',
    requestId,
    schoolId,
    ...defined,
    status: 'pending',
    requestedBy: userId,
    requestedAt: now,
    gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId),
    gsi1sk: moneyRequestGsi1sk('pending', now),
    createdAt: now,
    createdBy: userId,
    updatedAt: now,
    updatedBy: userId,
    version: 1,
  };
}

export function moneyRequestEntityToDto(e: MoneyRequestEntity) {
  return {
    id: e.requestId,
    schoolId: e.schoolId,
    kind: e.kind,
    status: e.status,
    reason: e.reason,
    amount: e.amount,
    currency: e.currency,
    studentIds: e.studentIds,
    ...(e.targetId ? { targetId: e.targetId } : {}),
    ...(e.details ? { details: e.details } : {}),
    requestedBy: e.requestedBy,
    requestedAt: e.requestedAt,
    ...(e.decidedBy ? { decidedBy: e.decidedBy } : {}),
    ...(e.decidedAt ? { decidedAt: e.decidedAt } : {}),
    ...(e.approvalNotes ? { approvalNotes: e.approvalNotes } : {}),
    ...(e.declineReason ? { declineReason: e.declineReason } : {}),
    ...(e.resultId ? { resultId: e.resultId } : {}),
    updatedAt: e.updatedAt,
  };
}
