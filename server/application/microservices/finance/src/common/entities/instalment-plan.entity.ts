/**
 * Instalment plan (#1875): an immutable dated promise to pay a balance in
 * dated parts. A plan row is never edited: a newer plan row supersedes it and
 * a `plan_cancelled` row ends it. Nothing here touches invoices or the ledger.
 * #2357: a plan made while finMoneyApprovals is on carries `needsAgreement`
 * and starts only once a `plan_agreed` row records the family's agreement.
 *
 * PK: tenantId
 * SK: INSTALMENT#${schoolId}#${rowId}
 * GSI1PK: TENANT#{tid}#SCHOOL#{schoolId}
 * GSI1SK: INSTALMENT#${studentId}#${createdAt}   (existing GSI1, no new index)
 */

import { v4 as uuid } from 'uuid';
import { BaseEntity, GSIKeyBuilder } from './base.entity';

export type InstalmentPlanKind = 'plan' | 'plan_cancelled' | 'plan_agreed';

export interface InstalmentPlanEntity extends BaseEntity {
  entityType: 'INSTALMENT_PLAN';
  /** This row's id; for `plan_cancelled` and `plan_agreed`, `planId` names the plan. */
  rowId: string;
  kind: InstalmentPlanKind;
  schoolId: string;
  studentId: string;
  instalments?: Array<{ dueDate: string; amount: number }>;
  /** The account's lifetime payments and balance when the plan was made. */
  totalPaidAtPlan?: number;
  balanceAtPlan?: number;
  planId?: string;
  note?: string;
  needsAgreement?: boolean;
  agreedVia?: 'family' | 'recorded';
  gsi1pk: string;
  gsi1sk: string;
}

export const INSTALMENT_PLAN_PREFIX = 'INSTALMENT#';

export function createInstalmentPlanEntity(
  tenantId: string,
  schoolId: string,
  data: Pick<InstalmentPlanEntity, 'kind' | 'studentId' | 'instalments' | 'totalPaidAtPlan' | 'balanceAtPlan' | 'planId' | 'note' | 'needsAgreement' | 'agreedVia'>,
  userId: string,
  rowId: string = uuid(),
): InstalmentPlanEntity {
  const now = new Date().toISOString();
  const defined = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
  return {
    tenantId,
    entityKey: `INSTALMENT#${schoolId}#${rowId}`,
    entityType: 'INSTALMENT_PLAN',
    rowId,
    schoolId,
    ...(defined as typeof data),
    gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId),
    gsi1sk: `INSTALMENT#${data.studentId}#${now}`,
    createdAt: now,
    createdBy: userId,
    updatedAt: now,
    updatedBy: userId,
    version: 1,
  };
}
