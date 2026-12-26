import { PaymentEntity } from '../entities/payment.entity';
import type { Payment, PaymentTarget } from '@aibrains/shared-types';

export interface PaymentEnrichment {
  studentId?: string;
  studentName?: string;
  invoiceNumber?: string | null;
  targets?: PaymentTarget[];
}

export function paymentEntityToDto(
  entity: PaymentEntity,
  enrichment?: PaymentEnrichment,
): Payment {
  const studentId = enrichment?.studentId ?? entity.studentId ?? undefined;
  return {
    id: entity.paymentId,
    // EPIC-FB FB-4.1 — null on multi-target family payments; the response
    // schema's representation matrix ties these scalars to applications[].
    invoiceId: entity.invoiceId,
    studentAccountId: entity.studentAccountId,
    ...(studentId ? { studentId } : {}),
    // FB-4.1 — optional family reporting stamp (multi-target only).
    ...(entity.familyId ? { familyId: entity.familyId } : {}),
    schoolId: entity.schoolId,
    amount: entity.amount,
    // P0.12: entity.currency widened to `string`; DTO keeps enum. Safe cast.
    currency: entity.currency as 'NPR' | 'USD' | 'INR' | 'GBP' | 'AUD' | 'CAD',
    gateway: entity.gateway,
    gatewayTransactionId: entity.gatewayTransactionId,
    gatewaySessionId: entity.gatewaySessionId,
    status: entity.status,
    paidAt: entity.paidAt,
    paidBy: entity.paidBy,
    receiptNumber: entity.receiptNumber,
    metadata: entity.metadata,
    ...(typeof entity.metadata?.payerName === 'string' ? { payerName: entity.metadata.payerName } : {}),
    ...(entity.metadata?.paidWith === 'card' || entity.metadata?.paidWith === 'phone_wallet' ? { paidWith: entity.metadata.paidWith } : {}),
    refunds: (entity.refunds ?? []).map(r => ({
      id: r.id,
      paymentId: r.paymentId,
      amount: r.amount,
      reason: r.reason,
      gatewayRefundId: r.gatewayRefundId,
      status: r.status,
      refundedAt: r.refundedAt,
      createdAt: r.createdAt,
      ...(r.returnMethod ? { returnMethod: r.returnMethod } : {}),
    })),
    ...(enrichment?.studentName ? { studentName: enrichment.studentName } : {}),
    ...(enrichment?.invoiceNumber !== undefined ? { invoiceNumber: enrichment.invoiceNumber || null } : {}),
    ...(enrichment?.targets ? { targets: enrichment.targets } : {}),
    // Sprint A.2 Codex round-2 — pass both grade-snapshot fields
    // through to the response DTO. Plan A.2 acceptance ("Mapper
    // passes through") was previously not honored on Payment at all;
    // round-2 closes the contract-completeness gap.
    ...(entity.clearance ? { clearance: entity.clearance } : {}),
    ...(entity.clearanceAt ? { clearanceAt: entity.clearanceAt } : {}),
    ...(entity.clearanceBy ? { clearanceBy: entity.clearanceBy } : {}),
    ...(entity.bounceReason ? { bounceReason: entity.bounceReason } : {}),
    gradeLevel: entity.gradeLevel,
    gradeLevelResolutionStatus: entity.gradeLevelResolutionStatus,
    // Pilot PD.2.1 — per-target allocation breakdown. Sparse on
    // pre-PD and V1-single-invoice payments; populated when
    // recordManualPayment / completePayment chose to record a
    // split (invoice + opening_balance).
    ...(entity.applications ? { applications: entity.applications } : {}),
    ...(entity.discounts ? { discounts: entity.discounts } : {}),
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}
