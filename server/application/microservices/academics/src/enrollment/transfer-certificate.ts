import { ConflictException } from '@nestjs/common';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { flag } from '@app/common-utils';
import type { TransferCertificateDto } from '@aibrains/shared-types';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

export interface TransferCertificateWrite {
  /** Appended to the ending association's SET. */
  set: string;
  values: Record<string, string>;
  /** Claims the number at the school in the same transaction. */
  claim: TransactItem;
  after: { transferCertificateNumber: string; transferCertificateIssueDate: string };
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
): Promise<TransferCertificateWrite | undefined> {
  if (!tc) return undefined;
  if (!['on', 'enforce'].includes((await flag('academics', 'acadTransferCertificate')) ?? 'off')) {
    throw new ConflictException({ code: 'TRANSFER_CERTIFICATE_DISABLED', message: 'Transfer certificates are not turned on for this tenant', meta: { flag: 'acadTransferCertificate' } });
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
    after: { transferCertificateNumber: tc.transferCertificateNumber, transferCertificateIssueDate: tc.issueDate },
  };
}

/** The refusal when the transaction failed on the TC claim at `index`. */
export function transferCertificateConflict(error: unknown, index: number, number?: string): ConflictException | undefined {
  const cancelled = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  if (cancelled?.name !== 'TransactionCanceledException' || cancelled.CancellationReasons?.[index]?.Code !== 'ConditionalCheckFailed') return undefined;
  return new ConflictException({ code: 'TRANSFER_CERTIFICATE_NUMBER_TAKEN', message: 'Another student at this school holds this transfer certificate number', meta: { transferCertificateNumber: number } });
}
