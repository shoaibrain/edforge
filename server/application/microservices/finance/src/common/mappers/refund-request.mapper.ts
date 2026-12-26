import { RefundRequestEntity } from '../entities/refund-request.entity';
import type { RefundRequest } from '@aibrains/shared-types';

export function refundRequestEntityToDto(entity: RefundRequestEntity): RefundRequest {
  return {
    id: entity.refundId,
    paymentId: entity.paymentId,
    invoiceId: entity.invoiceId,
    studentId: entity.studentId,
    schoolId: entity.schoolId,
    amount: entity.amount,
    currency: entity.currency as any,
    reason: entity.reason,
    requestedBy: entity.requestedBy,
    requestedAt: entity.requestedAt,
    status: entity.status,
    ...(entity.bills ? { bills: entity.bills } : {}),
    ...(entity.returnMethod ? { returnMethod: entity.returnMethod } : {}),
    approvedBy: entity.approvedBy,
    approvedAt: entity.approvedAt,
    rejectedReason: entity.rejectedReason,
    withdrawnAt: entity.withdrawnAt,
    closedBy: entity.closedBy,
    closedAt: entity.closedAt,
    closedReason: entity.closedReason,
    processedAt: entity.processedAt,
    gatewayRefundId: entity.gatewayRefundId,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}
