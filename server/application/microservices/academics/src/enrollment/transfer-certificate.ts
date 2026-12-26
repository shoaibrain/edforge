import { ConflictException } from '@nestjs/common';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn } from '@app/common-utils';
import type { TransferCertificateDto } from '@aibrains/shared-types';
import type { TransferCertificateDuesNote } from './transfer-certificate-dues';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

export interface TransferCertificateWrite {
  /** Appended to the ending association's SET. */
  set: string;
  values: Record<string, string>;
  /** Claims the number at the school in the same transaction. */
  claim: TransactItem;
  after: { transferCertificateNumber: string; transferCertificateIssueDate: string; duesOverrideReason?: string; duesBalance?: number };
}

export function transferCertificateClaimKey(schoolId: string, number: string): string {
  return `TC_NUMBER#${schoolId}#${number.normalize('NFKC').trim().toUpperCase()}`;
}

/**
 * ACAD-8.B09 (#1262.2) — the TC number and date go on the ending
 * StudentSchoolAssociation (ADR-11), and the number is claimed at the school
 * so two leavers cannot hold one TC; the same student retrying keeps it.
 * Behind `acadTransferCertificate` (default off).
 */
export async function transferCertificateWrite(
  table: string,
  tenantId: string,
  schoolId: string,
  studentId: string,
  tc: TransferCertificateDto | undefined,
  now: string,
  dues?: TransferCertificateDuesNote,
): Promise<TransferCertificateWrite | undefined> {
  if (!tc) return undefined;
  if (!(await academicFlagOn('acadTransferCertificate', tenantId))) {
    throw new ConflictException({ code: 'TRANSFER_CERTIFICATE_DISABLED', message: 'Transfer certificates are not turned on for this tenant', meta: { flag: 'acadTransferCertificate' } });
  }
  // No number: the certificate is issued after the leaving commits, which numbers and claims it.
  if (!tc.transferCertificateNumber) return undefined;
  if (await academicFlagOn('acadIssuedDocuments', tenantId)) {
    throw new ConflictException({ code: 'TRANSFER_CERTIFICATE_NUMBER_ASSIGNED', message: 'The system numbers this certificate; leave the number out' });
  }
  return {
    set: ', transferCertificateNumber = :tcNumber, transferCertificateIssueDate = :tcDate',
    values: { ':tcNumber': tc.transferCertificateNumber, ':tcDate': tc.issueDate },
    claim: {
      Put: {
        TableName: table,
        Item: {
          tenantId, entityKey: transferCertificateClaimKey(schoolId, tc.transferCertificateNumber), entityType: 'TRANSFER_CERTIFICATE_NUMBER',
          schoolId, studentId, transferCertificateNumber: tc.transferCertificateNumber, issueDate: tc.issueDate, createdAt: now,
        },
        ConditionExpression: 'attribute_not_exists(entityKey) OR studentId = :sid',
        ExpressionAttributeValues: { ':sid': studentId },
      },
    },
    after: { transferCertificateNumber: tc.transferCertificateNumber, transferCertificateIssueDate: tc.issueDate, ...dues },
  };
}

/** The refusal when the transaction failed on the TC claim at `index`. */
export function transferCertificateConflict(error: unknown, index: number, number?: string): ConflictException | undefined {
  const cancelled = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  if (cancelled?.name !== 'TransactionCanceledException' || cancelled.CancellationReasons?.[index]?.Code !== 'ConditionalCheckFailed') return undefined;
  return new ConflictException({ code: 'TRANSFER_CERTIFICATE_NUMBER_TAKEN', message: 'Another student at this school holds this transfer certificate number', meta: { transferCertificateNumber: number } });
}
