import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { PaymentsSummary } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { localIsoDate } from '../common/utils/local-date.util';
import { fromPaisa, toPaisa } from '../common/utils/money';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * GSI1SK is `PAYMENT#{status}#{instant}`. The instant is `paidAt` for a
 * completed payment, kept through partial and full refunds. It is
 * `createdAt` for a pending or failed one, and the void time for a voided one.
 */
const CLOSED_RANGE_STATUSES = ['completed', 'pending', 'processing', 'failed', 'refunded', 'partially_refunded'];

const PROJECTION = '#entityType, #status, #amount, #paidAt, #createdAt, #refunds';
const PROJECTION_NAMES = {
  '#entityType': 'entityType',
  '#status': 'status',
  '#amount': 'amount',
  '#paidAt': 'paidAt',
  '#createdAt': 'createdAt',
  '#refunds': 'refunds',
};

function shiftDay(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The school's day of a payment, from `paidAt`, else `createdAt`; null when neither is a valid date. */
export function schoolDayOf(timeZone: string, paidAt?: string | null, createdAt?: string | null): string | null {
  for (const value of [paidAt, createdAt]) {
    if (!value) continue;
    const at = new Date(value);
    if (!Number.isNaN(at.getTime())) return localIsoDate(timeZone, at);
  }
  return null;
}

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
 * With a range, each status prefix is read only over its slice of the sort
 * key, widened by a day each side because the key is a UTC instant and the
 * range is in school days. The voided prefix has no upper bound: a void is
 * keyed by when it happened, which can be after the range. The read stops at
 * a page and time budget, well inside the API's 29 s, and then says so with
 * `truncated` rather than returning a short total as if it were whole.
 */
@Injectable()
export class PaymentsSummaryService {
  limits = { pageSize: 500, maxPages: 40, timeBudgetMs: 15_000 };
  private readonly logger = new Logger(PaymentsSummaryService.name);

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

    const ranges: Array<{ lower: string; upper: string }> = [];
    if (!range.from && !range.to) {
      ranges.push({ lower: 'PAYMENT#', upper: 'PAYMENT#~' });
    } else {
      const lowerDay = range.from ? shiftDay(range.from, -1) : '';
      const upperDay = range.to ? `${shiftDay(range.to, 1)}~` : '~';
      for (const status of CLOSED_RANGE_STATUSES) {
        ranges.push({ lower: `PAYMENT#${status}#${lowerDay}`, upper: `PAYMENT#${status}#${upperDay}` });
      }
      ranges.push({ lower: `PAYMENT#cancelled#${lowerDay}`, upper: 'PAYMENT#cancelled#~' });
    }

    const startedAt = Date.now();
    let pages = 0;
    let truncated = false;
    let undated = 0;
    read: for (const keyRange of ranges) {
      let cursor: Record<string, any> | undefined;
      do {
        if (pages >= this.limits.maxPages || Date.now() - startedAt >= this.limits.timeBudgetMs) {
          truncated = true;
          break read;
        }
        const result = await this.dynamoDBClient.queryGSI<PaymentEntity>(
          client,
          'GSI1',
          gsi1pk,
          undefined,
          'eq',
          '#entityType = :entityType',
          { ':entityType': 'PAYMENT' },
          PROJECTION_NAMES,
          this.limits.pageSize,
          true,
          cursor,
          keyRange,
          PROJECTION,
        );
        pages++;

        for (const p of result.items) {
          if (range.from || range.to) {
            const day = schoolDayOf(timeZone, p.paidAt, p.createdAt);
            if (!day) {
              undated++;
              continue;
            }
            if ((range.from && day < range.from) || (range.to && day > range.to)) continue;
          }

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
    }

    if (undated) {
      this.logger.warn(`payments summary skipped ${undated} payment(s) with no valid date (school ${schoolId})`);
    }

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
      truncated,
      generatedAt: new Date().toISOString(),
    };
  }
}
