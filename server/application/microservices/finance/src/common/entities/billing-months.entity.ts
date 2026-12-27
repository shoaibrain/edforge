/**
 * The months a school bills its monthly fees. One row per school, read by key
 * only (no index).
 *
 * PK: tenantId
 * SK: BILLING_MONTHS#{schoolId}
 */

import type { CalendarSystem } from '../../invoices/invoice-totals';
import { BaseEntity, EntityKeyBuilder } from './base.entity';

export interface BillingMonthsEntity extends BaseEntity {
  entityType: 'BILLING_MONTHS';
  schoolId: string;
  /** The calendar `months` are numbered in. A row for another calendar is ignored. */
  calendarSystem: CalendarSystem;
  months: number[];
}

export function createBillingMonthsEntity(
  tenantId: string,
  schoolId: string,
  calendarSystem: CalendarSystem,
  months: number[],
  userId: string,
): BillingMonthsEntity {
  const now = new Date().toISOString();
  return {
    tenantId,
    entityKey: EntityKeyBuilder.billingMonths(schoolId),
    entityType: 'BILLING_MONTHS',
    schoolId,
    calendarSystem,
    months,
    createdAt: now,
    createdBy: userId,
    updatedAt: now,
    updatedBy: userId,
    version: 1,
  };
}
