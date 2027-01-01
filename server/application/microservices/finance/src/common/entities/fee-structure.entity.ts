/**
 * Fee Structure Entity
 *
 * DynamoDB entity for school fee structures.
 * PK: tenantId
 * SK: FEE_STRUCTURE#{schoolId}#{feeStructureId}
 * GSI1PK: TENANT#{tid}#SCHOOL#{schoolId}
 * GSI1SK: FEE_STRUCTURE#{feeType}#{name}
 */

import { v4 as uuid } from 'uuid';
import { BaseEntity, EntityKeyBuilder, GSIKeyBuilder } from './base.entity';
import type { FeeType, FeeFrequency, TaxType, FeeAssignmentMode } from '@aibrains/shared-types';
import type { ScheduledPrice } from '../../fee-structures/price-schedule';

export interface DueDateRule {
  type: 'days_after_enrollment' | 'fixed_day_of_month' | 'on_enrollment' | 'days_after_issue' | 'fixed_day_of_next_month';
  days?: number;
  dayOfMonth?: number;
}

export interface FeeStructureEntity extends BaseEntity {
  entityType: 'FEE_STRUCTURE';
  feeStructureId: string;
  schoolId: string;
  name: string;
  description?: string;
  academicYear: string;
  academicYearId?: string;
  feeType: FeeType;
  amount: number;
  /** No set price: `amount` is stored 0 and each bill takes the amount typed for it. */
  amountVaries?: boolean;
  currency: string;
  taxRate: number;
  taxType: TaxType;
  frequency: FeeFrequency;
  gradeLevels: string[];
  /** Absent on rows written before #1589: read as `'grade'`. */
  assignmentMode?: FeeAssignmentMode;
  isActive: boolean;
  /** Set by delete(); a deleted fee stays stored so invoices and the fee-family guard still see it. */
  deletedAt?: string;
  autoApplyOnEnrollment?: boolean;
  proRateOnMidTermEntry?: boolean;
  versionParentId?: string;
  /** Set by `scripts/dedupe-fee-structures.ts` on a retired copy: the fee it duplicated. */
  duplicateOfFeeStructureId?: string;
  templateParentId?: string;
  isOverride?: boolean;
  effectiveFrom: string;
  effectiveTo?: string;
  dueDateRule?: DueDateRule;
  enrollmentTypes?: ('new_admission' | 'transfer' | 'returning' | 're_enrollment')[];
  /** #1512 — prices this fee takes from later dates, in date order; billing picks the one in force on the bill's period. */
  priceSchedule?: ScheduledPrice[];
  /** Set on a version a price change retired, so a page that read it cannot save to it. */
  replacedByFeeStructureId?: string;
  /** #1512 — on a version a price change created: the fee it changes the price of, when the change waits for a date. */
  scheduledForFeeStructureId?: string;
  /** #1512 — why this version's price was changed. */
  changeReason?: string;

  // GSI keys
  gsi1pk: string;
  gsi1sk: string;
}

export function createFeeStructureEntity(
  tenantId: string,
  schoolId: string,
  data: {
    name: string;
    description?: string;
    academicYear: string;
    academicYearId: string;
    feeType: FeeType;
    amount: number;
    amountVaries?: boolean;
    currency: string;
    taxRate?: number;
    taxType?: TaxType;
    frequency: FeeFrequency;
    gradeLevels?: string[];
    assignmentMode?: FeeAssignmentMode;
    autoApplyOnEnrollment?: boolean;
    proRateOnMidTermEntry?: boolean;
    effectiveFrom: string;
    effectiveTo?: string;
    dueDateRule?: DueDateRule;
    enrollmentTypes?: ('new_admission' | 'transfer' | 'returning' | 're_enrollment')[];
  },
  userId: string,
): FeeStructureEntity {
  const feeStructureId = uuid();
  const now = new Date().toISOString();

  return {
    tenantId,
    entityKey: EntityKeyBuilder.feeStructure(schoolId, feeStructureId),
    entityType: 'FEE_STRUCTURE',
    feeStructureId,
    schoolId,
    name: data.name,
    description: data.description,
    academicYear: data.academicYear,
    academicYearId: data.academicYearId,
    feeType: data.feeType,
    amount: data.amount,
    ...(data.amountVaries ? { amountVaries: true } : {}),
    currency: data.currency,
    taxRate: data.taxRate ?? 0,
    taxType: data.taxType || 'none',
    frequency: data.frequency,
    gradeLevels: data.gradeLevels || [],
    assignmentMode: data.assignmentMode ?? 'grade',
    isActive: true,
    autoApplyOnEnrollment: data.autoApplyOnEnrollment ?? false,
    proRateOnMidTermEntry: data.proRateOnMidTermEntry ?? false,
    effectiveFrom: data.effectiveFrom,
    effectiveTo: data.effectiveTo,
    dueDateRule: data.dueDateRule,
    enrollmentTypes: data.enrollmentTypes ?? [],

    gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId),
    gsi1sk: GSIKeyBuilder.entitySort('FEE_STRUCTURE', `${data.feeType}#${data.name.toUpperCase()}`),

    createdAt: now,
    createdBy: userId,
    updatedAt: now,
    updatedBy: userId,
    version: 1,
  };
}
