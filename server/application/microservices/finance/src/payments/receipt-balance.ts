import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { LedgerEntryEntity } from '../common/entities/ledger-entry.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';

/**
 * The account's balance just after a payment, from the ledger rows the payment
 * wrote. Undefined for a payment across several accounts, or when the ledger
 * cannot be read: a receipt prints no balance sooner than a doubtful one.
 */
export async function balanceAfterPayment(
  db: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  payment: Pick<PaymentEntity, 'tenantId' | 'paymentId' | 'studentAccountId'>,
): Promise<number | undefined> {
  if (!payment.studentAccountId) return undefined;
  try {
    const balances: number[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await db.query<LedgerEntryEntity>(
        client,
        payment.tenantId,
        `LEDGER#${payment.studentAccountId}#`,
        'referenceId = :paymentId AND entryType = :payment',
        { ':paymentId': payment.paymentId, ':payment': 'payment' },
        undefined,
        undefined,
        cursor,
      );
      balances.push(...page.items.map((e) => e.balance));
      cursor = page.lastEvaluatedKey
        ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString('utf8'))
        : undefined;
    } while (cursor);
    // A payment only credits, so its last row holds the lowest balance.
    return balances.length ? Math.min(...balances) : undefined;
  } catch {
    return undefined;
  }
}
