/**
 * Billed-twice decision (#2362): what finance staff decided about one fee a
 * student carries on more than one live invoice. One row per pair; a new
 * decision on the same pair replaces it, and the audit trail keeps each one.
 *
 * PK: tenantId
 * SK: BILLED_TWICE#${schoolId}#${pairKey}
 *
 * No GSI: a school's decisions are one base-table `begins_with` query.
 */

import { createHash } from 'crypto';
import type { BaseEntity } from './base.entity';

export type BilledTwiceDecisionKind = 'keep_both' | 'void_requested';

export interface BilledTwiceDecisionEntity extends BaseEntity {
  entityType: 'BILLED_TWICE_DECISION';
  pairKey: string;
  schoolId: string;
  studentId: string;
  feeStructureId: string;
  /** Sorted, without repeats: the exact invoice set the decision is about. */
  invoiceIds: string[];
  decision: BilledTwiceDecisionKind;
  reason: string;
  /** void_requested: the invoice staff asked the principal to void. */
  voidInvoiceId?: string;
  /**
   * The principal-approval request for the void. No such request exists yet
   * (lane 1, #2357 #2363 #2364), so it is always null today.
   */
  voidRequestId: string | null;
  decidedByRole?: string;
}

export const BILLED_TWICE_DECISION_PREFIX = 'BILLED_TWICE#';

export function billedTwiceDecisionKey(schoolId: string, pairKey: string): string {
  return `${BILLED_TWICE_DECISION_PREFIX}${schoolId}#${pairKey}`;
}

export function normaliseInvoiceIds(invoiceIds: readonly string[]): string[] {
  return [...new Set(invoiceIds)].sort();
}

/**
 * The pair's identity: the same student, fee and invoice set give the same
 * key whatever the order; any change to the set gives another, so a decision
 * never covers a repeat it was not made about.
 */
export function billedTwicePairKey(studentId: string, feeStructureId: string, invoiceIds: readonly string[]): string {
  const canonical = JSON.stringify(['v1', studentId, feeStructureId, normaliseInvoiceIds(invoiceIds)]);
  return createHash('sha256').update(canonical).digest('hex');
}
