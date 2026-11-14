import { BadRequestException, Injectable } from '@nestjs/common';
import type { PaymentsSummary } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { localIsoDate } from '../common/utils/local-date.util';
import { fromPaisa, toPaisa } from '../common/utils/money';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const PAGE_SIZE = 500;

interface Bucket {
  count: number;
  paisa: number;
}

/**
 * FIN-8.7 (F-14): the payments page's tiles, computed on the server from
 * every payment row. The page used to sum only the rows it had loaded, and
 * only `completed` ones, so "Collected" moved as the operator paged and
 * dropped partially refunded payments altogether.
 *
 * The walk has no page or item ceiling: a total that silently stops short is
 * the defect being fixed. At school volumes this is a few thousand rows.
 */
@Injectable()
export class PaymentsSummaryService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async getSummary(
    schoolId: string,
    context: RequestContext,
    range: { from?: string; to?: string } = {},
  ): Promise<PaymentsSummary> {
    for (const [field, value] of [['from', range.from], ['to', range.to]] as const) {
      if (value !== undefined && !ISO_DATE.test(value)) {
        throw new BadRequestException({
          code: FinanceErrors.PAYMENTS_SUMMARY_INVALID_PERIOD,
          message: `'${field}' must be an ISO date (YYYY-MM-DD); got '${value}'.`,
        });
      }
    }
    if (range.from && range.to && range.from > range.to) {
      throw new BadRequestException({
        code: FinanceErrors.PAYMENTS_SUMMARY_INVALID_PERIOD,
        message: `'from' (${range.from}) must be on or before 'to' (${range.to}).`,
      });
    }

    const timeZone = await this.identityClient.getTenantTimezone(context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    const bucket = (): Bucket => ({ count: 0, paisa: 0 });
    const completed = bucket();
    const partial = { ...bucket(), refundedPaisa: 0 };
    const refunded = bucket();
    const voided = bucket();
    const pending = bucket();
    const failed = bucket();
    const add = (b: Bucket, amount: number) => {
      b.count++;
      b.paisa += toPaisa(amount);
    };

    let cursor: Record<string, any> | undefined;
    do {
      const result = await this.dynamoDBClient.queryGSI<PaymentEntity>(
        client,
        'GSI1',
        gsi1pk,
        'PAYMENT#',
        'begins_with',
        'entityType = :entityType',
        { ':entityType': 'PAYMENT' },
        undefined,
        PAGE_SIZE,
        true,
        cursor,
      );

      for (const p of result.items) {
        const day = localIsoDate(timeZone, new Date(p.paidAt ?? p.createdAt));
        if ((range.from && day < range.from) || (range.to && day > range.to)) continue;

        const refundedPaisa = (p.refunds ?? []).reduce(
          (sum, r) => (r.status === 'completed' ? sum + toPaisa(r.amount) : sum),
          0,
        );
        switch (p.status) {
          case 'completed':
            add(completed, p.amount);
            break;
          case 'partially_refunded':
            add(partial, p.amount);
            partial.refundedPaisa += refundedPaisa;
            break;
          case 'refunded':
            refunded.count++;
            refunded.paisa += refundedPaisa;
            break;
          case 'cancelled':
            add(p.paidAt ? voided : failed, p.amount);
            break;
          case 'pending':
          case 'processing':
            add(pending, p.amount);
            break;
          default:
            add(failed, p.amount);
        }
      }

      cursor = result.lastEvaluatedKey
        ? JSON.parse(Buffer.from(result.lastEvaluatedKey, 'base64').toString('utf8'))
        : undefined;
    } while (cursor);

    const out = (b: Bucket) => ({ count: b.count, amount: fromPaisa(b.paisa) });
    const partialNetPaisa = partial.paisa - partial.refundedPaisa;
    return {
      schoolId,
      ...(range.from ? { from: range.from } : {}),
      ...(range.to ? { to: range.to } : {}),
      completed: out(completed),
      partiallyRefunded: {
        ...out(partial),
        refundedAmount: fromPaisa(partial.refundedPaisa),
        netAmount: fromPaisa(partialNetPaisa),
      },
      refunded: out(refunded),
      voided: out(voided),
      pending: out(pending),
      failed: out(failed),
      netCollected: fromPaisa(completed.paisa + partialNetPaisa),
      totalRefunded: fromPaisa(refunded.paisa + partial.refundedPaisa),
      totalCount:
        completed.count + partial.count + refunded.count + voided.count + pending.count + failed.count,
      generatedAt: new Date().toISOString(),
    };
  }
}
